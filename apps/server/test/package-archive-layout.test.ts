// 迁移 packages_per_project（#502）：节点包的主键改成「项目 + 名字 + 版本」，启动时把旧位置 `packages/<名>/<版本>.sflypkg` 的归档搬到
// `packages/<项目>/<名>/<版本>.sflypkg`。模拟旧库（只含这条迁移之前的迁移），按旧布局写入几个项目的归档，再用全部迁移重新启动：
// 每个版本都能下载、sha256 和记录一致；中途停下留下的半成品能接着做完；搬不成的让启动失败，说明写明是哪个版本、为什么。
import { createHash } from "node:crypto";
import { cp as copy, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { strToU8 } from "fflate";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultMigrationsDir } from "../src/db/database.js";
import { packageArchive, packageMetadata } from "./support/package-archive.js";
import { makeTempDir } from "./support/temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

/** 按名字找，不写编号：合入时排号会变。 */
const MIGRATION = "_packages_per_project";

/** 旧布局下的一个版本：项目、名字、版本，归档内容各不相同。 */
const SEEDS = [
	{ project: "default", name: "web-checks", version: "1.0" },
	{ project: "default", name: "web-checks", version: "1.1" },
	{ project: "alpha", name: "db-checks", version: "2.0" },
	{ project: "public", name: "sfly-std", version: "0.3.0" },
] as const;

const archiveOf = (seed: (typeof SEEDS)[number]) =>
	packageArchive(packageMetadata({ name: seed.name, version: seed.version }), {
		[`${seed.name.replace("-", "_")}-${seed.version}-py3-none-any.whl`]: strToU8(
			`${seed.project}/${seed.name}@${seed.version}`,
		),
	});
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const oldPath = (name: string, version: string) => join("packages", name, `${version}.sflypkg`);
const newPath = (project: string, name: string, version: string) =>
	join("packages", project, name, `${version}.sflypkg`);
const present = (path: string) =>
	stat(path).then(
		() => true,
		() => false,
	);

describe("升级：节点包按项目分（主键和磁盘路径，#502）", () => {
	let cp: TestControlPlane;
	const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => {
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			return (await client.query(sql, params)).rows as T[];
		} finally {
			await client.end();
		}
	};
	/** 按旧布局登记一个版本：库里一行，文件写在 `relative`（不写文件时只有行）。 */
	const seed = async (
		s: { project: string; name: string; version: string },
		archive: Uint8Array,
		relative: string | null,
		filePath = oldPath(s.name, s.version),
	) => {
		await query(
			`insert into node_packages (name, version, project_id, metadata, file_path, sha256, size, published_at)
			 values ($1, $2, $3, $4, $5, $6, $7, now())`,
			[
				s.name,
				s.version,
				s.project,
				JSON.stringify(packageMetadata({ name: s.name, version: s.version })),
				filePath,
				sha256(archive),
				archive.byteLength,
			],
		);
		if (relative === null) return;
		await mkdir(dirname(join(cp.dataDir, relative)), { recursive: true });
		await writeFile(join(cp.dataDir, relative), archive);
	};
	const download = async (project: string, name: string, version: string) => {
		const res = await cp.fetch(`/projects/${project}/packages/${name}/versions/${version}/archive`);
		expect(res.status, `${project}/${name}@${version}`).toBe(200);
		return new Uint8Array(await res.arrayBuffer());
	};
	const filePathOf = async (project: string, name: string, version: string) =>
		(
			await query<{ file_path: string }>(
				"select file_path from node_packages where project_id = $1 and name = $2 and version = $3",
				[project, name, version],
			)
		)[0]?.file_path;

	beforeAll(async () => {
		const dir = await makeTempDir("sfly-migrations-");
		await copy(defaultMigrationsDir, dir, { recursive: true });
		const journalPath = join(dir, "meta", "_journal.json");
		const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
			entries: { tag: string }[];
		};
		const at = journal.entries.findIndex((e) => e.tag.endsWith(MIGRATION));
		expect(at, `迁移日志里没有 ${MIGRATION}`).toBeGreaterThan(0);
		journal.entries = journal.entries.slice(0, at);
		await writeFile(journalPath, JSON.stringify(journal));
		cp = await startTestControlPlane({ migrationsDir: dir });
		await query(
			"insert into projects (id, display_name, created_at) values ('alpha', 'alpha', now())",
		);
		await cp.users.joinProject("tester", "alpha", "editor");
		for (const s of SEEDS) await seed(s, archiveOf(s), oldPath(s.name, s.version));
		// 旧主键：别的项目里同名同版本插不进去（这条测试没有在空转）。
		await expect(
			seed({ project: "alpha", name: "web-checks", version: "1.0" }, archiveOf(SEEDS[0]), null),
		).rejects.toThrow(/node_packages_name_version_pk/);
		await cp.restart(undefined, { migrationsDir: defaultMigrationsDir });
	});
	afterAll(async () => {
		await cp?.close();
	});

	it("每个版本都搬到 packages/<项目>/<名>/<版本>.sflypkg：能下载，sha256 和记录一致；旧位置和搬空的旧目录都没了", async () => {
		for (const s of SEEDS) {
			const archive = archiveOf(s);
			expect(await filePathOf(s.project, s.name, s.version)).toBe(
				newPath(s.project, s.name, s.version),
			);
			expect(sha256(await download(s.project, s.name, s.version))).toBe(sha256(archive));
			expect(await present(join(cp.dataDir, oldPath(s.name, s.version)))).toBe(false);
			expect(await present(join(cp.dataDir, "packages", s.name))).toBe(false);
		}
		// 公共项目里的包别的项目也读得到（readableProjects 不变）。
		expect(sha256(await download("alpha", "sfly-std", "0.3.0"))).toBe(sha256(archiveOf(SEEDS[3])));
	});

	it("新主键：两个项目可以各有一个同名同版本的包", async () => {
		const pk = await query<{ columns: string }>(
			`select string_agg(a.attname, ',' order by k.ord) as columns
			 from pg_constraint c
			 cross join lateral unnest(c.conkey) with ordinality as k(attnum, ord)
			 join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
			 where c.conrelid = 'node_packages'::regclass and c.contype = 'p'`,
		);
		expect(pk[0]?.columns).toBe("project_id,name,version");
	});

	it("中途停下留下的半成品：文件已经在新位置、行还是旧路径，重启时核对 sha256 之后只改行", async () => {
		const s = { project: "alpha", name: "half-moved", version: "1.0" };
		const archive = packageArchive(packageMetadata({ name: s.name, version: s.version }));
		await seed(s, archive, newPath(s.project, s.name, s.version));
		await cp.restart();
		expect(await filePathOf(s.project, s.name, s.version)).toBe(
			newPath(s.project, s.name, s.version),
		);
		expect(sha256(await download(s.project, s.name, s.version))).toBe(sha256(archive));
	});

	it("搬不成的让启动失败：说明写明搬了几个、哪个版本没搬成、为什么；补上文件之后重启就好了", async () => {
		const missing = { project: "default", name: "lost-file", version: "1.0" };
		const archive = packageArchive(
			packageMetadata({ name: missing.name, version: missing.version }),
		);
		await seed(missing, archive, null);
		const wrong = { project: "alpha", name: "wrong-sum", version: "1.0" };
		const wrongArchive = packageArchive(
			packageMetadata({ name: wrong.name, version: wrong.version }),
		);
		await seed(wrong, wrongArchive, null);
		await mkdir(dirname(join(cp.dataDir, newPath(wrong.project, wrong.name, wrong.version))), {
			recursive: true,
		});
		await writeFile(
			join(cp.dataDir, newPath(wrong.project, wrong.name, wrong.version)),
			strToU8("别的内容"),
		);
		const moved = { project: "alpha", name: "fine", version: "1.0" };
		const movedArchive = packageArchive(
			packageMetadata({ name: moved.name, version: moved.version }),
		);
		await seed(moved, movedArchive, oldPath(moved.name, moved.version));

		const failure = await cp.restart().then(
			() => undefined,
			(error: Error) => error.message,
		);
		expect(failure).toContain("搬了 1 个，2 个没搬成");
		expect(failure).toContain(
			`default/lost-file@1.0：旧位置 ${oldPath("lost-file", "1.0")} 没有文件`,
		);
		expect(failure).toContain(
			`alpha/wrong-sum@1.0：新位置 ${newPath("alpha", "wrong-sum", "1.0")} 的文件 sha256`,
		);
		// 没出错的那个照常搬了，下次启动不再碰它。
		expect(await filePathOf(moved.project, moved.name, moved.version)).toBe(
			newPath(moved.project, moved.name, moved.version),
		);

		const putBack = async (name: string, version: string, bytes: Uint8Array) => {
			await mkdir(join(cp.dataDir, "packages", name), { recursive: true });
			await writeFile(join(cp.dataDir, oldPath(name, version)), bytes);
		};
		await putBack(missing.name, missing.version, archive);
		await rm(join(cp.dataDir, newPath(wrong.project, wrong.name, wrong.version)));
		await putBack(wrong.name, wrong.version, wrongArchive);
		await cp.restart();
		expect(sha256(await download("default", "lost-file", "1.0"))).toBe(sha256(archive));
		expect(sha256(await download("alpha", "wrong-sum", "1.0"))).toBe(sha256(wrongArchive));
		expect(sha256(await download("alpha", "fine", "1.0"))).toBe(sha256(movedArchive));
	});
});

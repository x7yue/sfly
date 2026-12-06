// 控制面地址比较的成对用例表，以及把它们变成 shell 脚本的方法。
export interface AddressCase {
	expected: "same" | "diff";
	a: string;
	b: string;
}

const HOST = "http://host";
const LABEL_63 = "a".repeat(63);
const LABEL_64 = `${LABEL_63}a`;

/**
 * 成对的地址和期望结果。`python` 为假时（PATH 上没有 python3）整类 IPv6 都按「不同」比较。
 * 「认不出」的写法对自己、对一个合法地址、反过来三个方向都是「不同」；合法的写法对自己是「相同」。
 */
export function addressCases(options: { python: boolean }): AddressCase[] {
	const cases: AddressCase[] = [];
	const check = (expected: "same" | "diff", a: string, b: string) => {
		cases.push({ expected, a, b });
	};
	const bad = (...values: string[]) => {
		for (const value of values) {
			check("diff", value, value);
			check("diff", value, HOST);
			check("diff", HOST, value);
		}
	};
	const good = (...values: string[]) => {
		for (const value of values) check("same", value, value);
	};

	// 大小写、默认端口、末尾斜杠
	check("same", "http://sfly.internal:8080", "http://sfly.internal:8080/");
	check("same", "HTTP://Sfly.Internal:80/", "http://sfly.internal");
	check("same", "HtTpS://H.example:443", "https://h.example/");
	check("same", "http://host/path", "http://host/path/");
	check("same", "http://host/Path/A", "http://host/Path/A");
	check("same", "https://h:8443/a/b/", "HTTPS://H:8443/a/b");
	check("same", "http://127.0.0.1:8080", "http://127.0.0.1:8080/");
	check("same", "http://h-1.example-2.test", "http://H-1.EXAMPLE-2.TEST/");
	good(HOST, `http://${LABEL_63}.example`, `http://a.${LABEL_63}`);

	// 主机名：不合格的一律不同
	bad(
		"http://host-",
		"http://-host",
		"http://host-.example",
		"http://a.-b",
		"http://a-.b",
		"http://host.",
		"http://host..x",
		"http://.host",
		"http://ho..st",
		`http://${LABEL_64}.example`,
		`http://a.${LABEL_64}`,
		"http://ho_st",
		"http://ho+st",
		"http://ho,st",
		"http://ho=st",
		"http://ho~st",
		"http://ho%73t",
		"http://host%",
		"http://hôst",
		"http://例え.jp",
		"http://bücher.example",
		"http://ho st",
		"http://host:",
		"http://host:80:90",
		"http://",
		"http:///path",
	);

	// 国际化域名：xn-- 按普通 ASCII 原样比，非 ASCII 一律不同
	good("http://xn--bcher-kva.example", "http://xn--r8jz45g.jp");
	check("same", "http://xn--bcher-kva.example", "HTTP://XN--BCHER-KVA.EXAMPLE/");
	check("diff", "http://xn--bcher-kva.example", "http://bücher.example");
	check("diff", "http://bücher.example", "http://xn--bcher-kva.example");
	check("diff", "http://xn--bcher-kva.example", "http://xn--bcher-kvb.example");
	check("diff", "http://xn--bcher-kva.example", "http://bucher.example");

	// IPv4：只认四段十进制、无前导零
	good(
		"http://1.2.3.4a",
		"http://127.0.0.1",
		"http://0.0.0.0",
		"http://255.255.255.255",
		"http://10.0.0.1:8080",
		"http://1.2.3.4.example",
	);
	check("same", "http://192.168.1.1:80", "http://192.168.1.1/");
	check("diff", "http://127.0.0.1", "http://127.0.0.2");
	bad(
		"http://2130706433",
		"http://0177.0.0.1",
		"http://0x7f.0.0.1",
		"http://0x7f000001",
		"http://127.1",
		"http://127.0.1",
		"http://1.2.3.4.5",
		"http://256.0.0.1",
		"http://1.2.3.256",
		"http://127.0.0.01",
		"http://00.0.0.0",
		"http://01.2.3.4",
		"http://1.2.3.04",
		"http://1.2.3.4.",
		"http://.1.2.3.4",
		"http://1..3.4",
		"http://1.2.3.0x4",
		"http://0X7F.0.0.1",
		"http://0300.0250.0.1",
		"http://1234",
		"http://0",
		"http://1.2.3.-4",
		"http://999.999.999.999",
		"http://1.2.3.1000",
		"http://1.2.3",
		"http://1.2.3.99999999999999999999",
		"http://1.2.3.18446744073709551617",
		"http://99999999999999999999.1.1.1",
	);
	check("diff", "http://127.0.0.1", "http://2130706433");
	check("diff", "http://2130706433", "http://127.0.0.1");
	check("diff", "http://127.0.0.1", "http://0x7f.0.0.1");
	check("diff", "http://127.0.0.1", "http://0177.0.0.1");
	check("diff", "http://127.0.0.1", "http://127.1");

	// IPv6：交给 python3 的 ipaddress 解析，取 compressed
	if (options.python) {
		check("same", "HTTP://[2001:DB8::1]:80/", "http://[2001:db8::1]/");
		check("same", "http://[::1]:8080/", "http://[::1]:8080");
		check("same", "http://[2001:db8::1]", "http://[2001:0db8::1]");
		check("same", "http://[2001:db8:0:0:0:0:0:1]", "http://[2001:db8::1]");
		check("same", "http://[2001:0db8:0000:0000:0000:0000:0000:0001]", "http://[2001:DB8::1]");
		check("same", "http://[0:0:0:0:0:0:0:1]", "http://[::1]");
		check("same", "http://[0000:0000:0000:0000:0000:0000:0000:0000]", "http://[::]");
		check("same", "http://[::FFFF:1.2.3.4]:8080", "http://[::ffff:1.2.3.4]:8080/");
		check("same", "http://[::ffff:1.2.3.4]", "http://[::ffff:102:304]");
		check("same", "http://[2001:db8::]", "http://[2001:db8:0:0:0:0:0:0]");
		check("same", "http://[1:0:0:2:0:0:0:3]", "http://[1:0:0:2::3]");
		check("diff", "http://[2001:db8::1]", "http://[2001:db8::2]");
		check("diff", "http://[2001:db8::1]:8080", "http://[2001:db8::1]");
		check("diff", "http://[2001:db8::1]", "http://2001");
		check("diff", "http://[::1]", "http://127.0.0.1");
		check("diff", "http://[::1]", "http://[::2]");
		check("diff", "http://[2001:db8::1]", "https://[2001:db8::1]");
		check("diff", "http://[2001:db8::1]/a", "http://[2001:db8::1]/b");
		good(
			"http://[::1]",
			"http://[::]",
			"http://[fe80::1]",
			"http://[2001:db8::1]:9",
			"http://[::ffff:1.2.3.4]",
		);
	} else {
		bad(
			"http://[::1]",
			"http://[2001:db8::1]",
			"http://[2001:db8::1]:80",
			"http://[::ffff:1.2.3.4]",
		);
	}
	bad(
		"http://[:::]",
		"http://[::::]",
		"http://[1:::2]",
		"http://[1:2:3:4:5:6:7:8:9]",
		"http://[1:2:3:4:5:6:7]",
		"http://[::ffff:256.1.1.1]",
		"http://[::ffff:1.2.3]",
		"http://[::ffff:1.2.3.4.5]",
		"http://[::ffff:01.2.3.4]",
		"http://[1::2::3]",
		"http://[:1]",
		"http://[1:]",
		"http://[:1:2:3:4:5:6:7]",
		"http://[12345::1]",
		"http://[g::1]",
		"http://[gggg::1]",
		"http://[::1%25eth0]",
		"http://[fe80::1%25eth0]",
		"http://[fe80::1%eth0]",
		"http://[fe80::1%]",
		"http://[fe80::1%a]",
		"http://[fe80::1%1]",
		"http://[fe80::1%0]",
		"http://[::1%eb]",
		"http://[fe80::1%25]",
		"http://[fe80::1%25a]",
		"http://[1%a]",
		"http://[]",
		"http://[1]",
		"http://[:]",
		"http://[::1",
		"http://::1",
		"http://[::1]:",
		"http://[::1]:abc",
		"http://[::1]x",
		"http://[::1]/[x]",
		"http://[::1]]",
		"http://[[::1]]",
		"http://[ ::1]",
		"http://[::1 ]",
		"http://[::1]:0",
		"http://[::1]:65536",
		"http://[::1]:080",
		"http://[1.2.3.4]",
		"http://[example::1]",
		"http://[::1.2.3.4.5]",
	);

	// 端口
	check("diff", "https://h:80", "https://h");
	check("diff", "http://h:443", "http://h");
	check("diff", "http://h:8080", "http://h:8081");
	check("diff", "http://host:80", "http://host:8080");
	bad(
		"http://host:0",
		"http://host:65536",
		"http://host:080",
		"http://host:8080x",
		"http://host:-1",
		"http://host:abc",
		"http://host:99999999999999999999",
		"http://host:4294967297",
		"http://host:18446744073709551617",
		"http://host:18446744073709551616",
		"http://host:+80",
		"http://host:8 0",
		"http://127.0.0.1:",
		"http://1.2.3.4:0",
	);

	// 路径、协议和其他写法
	check("diff", HOST, "https://host");
	check("diff", "http://host/path/A", "http://host/path/a");
	check("diff", "http://host/a", "http://host/b");
	check("diff", "http://host/a", "http://host/a/b");
	check("diff", HOST, "http://host/a");
	check("diff", "http://host1", "http://host2");
	check("diff", "http://host/%2f", "http://host/%2F");
	check("diff", "http://host./", "http://host/");
	bad(
		"",
		" ",
		"not a url",
		"host",
		"host:8080",
		"//host",
		"ftp://host",
		"file:///x",
		"http:/host",
		"http://u@host",
		"http://u:p@host",
		"http://u:p@host:8080/",
		"http://@host",
		"http://host@",
		"http://host/a@b",
		"http://host?x=1",
		"http://host/?x=1",
		"http://host/p?x",
		"http://host#f",
		"http://host/p#f",
		"http://host/p?x#f",
		"http://host//",
		"http://host/a//",
		"http://host///",
		"http://host//a//",
		"http://host\\path",
		"http://host/a b",
		"http://host/ü",
		'http://host/"q"',
		"http://host/'q'",
		"http://host/*",
		"http://host/$x",
		"http://host/`x`",
		"http://host/[x]",
		"httpx://host",
		"http//host",
		"http:host",
	);
	check("diff", "http://host\n", HOST);
	check("diff", "http://host/a\n/b", "http://host/a\n/b");
	check("diff", "http://host\r", HOST);
	check("diff", "http://host\t", HOST);
	return cases;
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * 生成一个 POSIX sh 脚本：先加载 `functionsFile`（里面有 `same_control_plane`），逐条比较，
 * 每条打印一行 `序号 结果 标准输出是否非空 标准错误是否非空`（结果是 same 或 diff，后两项是 0 或 1）。
 * 比较过程自己的标准输出、标准错误重定向到 `outFile`、`errFile`，不混进结果。
 */
export function addressDriverScript(
	functionsFile: string,
	outFile: string,
	errFile: string,
	cases: readonly AddressCase[],
): string {
	const lines = [
		`. ${quote(functionsFile)}`,
		`d_out=${quote(outFile)}`,
		`d_err=${quote(errFile)}`,
		"d_check() {",
		'\tif same_control_plane "$2" "$3" >"$d_out" 2>"$d_err"; then d_got=same; else d_got=diff; fi',
		"\td_o=0 d_e=0",
		'\tif [ -s "$d_out" ]; then d_o=1; fi',
		'\tif [ -s "$d_err" ]; then d_e=1; fi',
		'\tprintf \'%s %s %s %s\\n\' "$1" "$d_got" "$d_o" "$d_e"',
		"}",
	];
	cases.forEach((c, index) => {
		lines.push(`d_check ${index} ${quote(c.a)} ${quote(c.b)}`);
	});
	return `${lines.join("\n")}\n`;
}

export interface AddressMismatch {
	index: number;
	a: string;
	b: string;
	problem: string;
}

/** 对照驱动脚本的输出和期望：返回所有不符的条目（没有时为空数组）。 */
export function addressMismatches(
	cases: readonly AddressCase[],
	driverOutput: string,
): AddressMismatch[] {
	const results = new Map<number, string[]>();
	for (const line of driverOutput.split("\n")) {
		if (line === "") continue;
		const [index, ...rest] = line.split(" ");
		results.set(Number(index), rest);
	}
	const mismatches: AddressMismatch[] = [];
	cases.forEach((c, index) => {
		const [got, out, err] = results.get(index) ?? [];
		const base = { index, a: c.a, b: c.b };
		if (got === undefined) mismatches.push({ ...base, problem: "没有结果" });
		else if (got !== c.expected)
			mismatches.push({ ...base, problem: `期望 ${c.expected}，得到 ${got}` });
		else if (out !== "0" || err !== "0")
			mismatches.push({ ...base, problem: `比较过程有输出（标准输出 ${out}，标准错误 ${err}）` });
	});
	return mismatches;
}

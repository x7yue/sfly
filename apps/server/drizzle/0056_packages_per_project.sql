-- 节点包的名字项目内唯一（#502）：两个项目可以各发布一个同名同版本的包。归档文件搬到按项目分的路径由启动时做（archive-layout.ts）。
ALTER TABLE "node_packages" DROP CONSTRAINT "node_packages_name_version_pk";--> statement-breakpoint
ALTER TABLE "node_packages" ADD CONSTRAINT "node_packages_project_id_name_version_pk" PRIMARY KEY("project_id","name","version");
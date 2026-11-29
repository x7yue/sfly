-- Agent 的名字项目内唯一（#502）：主键改成项目 + 名字，两个项目可以各有一台同名的 Agent。
ALTER TABLE "agents" DROP CONSTRAINT "agents_pkey";--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_project_id_name_pk" PRIMARY KEY("project_id","name");

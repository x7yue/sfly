-- 会话在工作台上的工作区目录（#1134，ADR 0035）：新建的会话写 /work/sessions/<会话 ID>；之前建的会话是空，继续用共用的 /work。
ALTER TABLE "sessions" ADD COLUMN "workdir" text;

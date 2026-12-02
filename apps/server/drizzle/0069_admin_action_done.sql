-- 平台管理员的操作记录加「做了什么」（#1089）：写入的那一处做成之后算好，请求结束时和状态码一起回填；之前的记录是空，页面照旧显示接口和资源。
ALTER TABLE "platform_admin_actions" ADD COLUMN "done" jsonb;

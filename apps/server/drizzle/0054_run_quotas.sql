CREATE TABLE "run_quotas" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"inputs_bytes" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
INSERT INTO "run_quotas" ("run_id", "inputs_bytes")
SELECT r.id, coalesce(tb.n, 0) + coalesce(pb.n, 0)
FROM runs r
LEFT JOIN (SELECT c.run_id, sum(octet_length(t.inputs::text)) AS n
           FROM runs rr
           JOIN chain_instances c ON c.run_id = rr.id
           JOIN tasks t ON t.chain_instance_id = c.id
           WHERE rr.status = 'running' AND t.inputs IS NOT NULL
           GROUP BY c.run_id) tb ON tb.run_id = r.id
LEFT JOIN (SELECT c.run_id, sum(octet_length(c.params::text)) AS n
           FROM runs rr
           JOIN chain_instances c ON c.run_id = rr.id
           WHERE rr.status = 'running' AND c.depth > 0
           GROUP BY c.run_id) pb ON pb.run_id = r.id
WHERE r.status = 'running'
ON CONFLICT ("run_id") DO NOTHING;

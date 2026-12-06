ALTER TABLE "run_quotas" ADD COLUMN "outputs_bytes" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
INSERT INTO "run_quotas" ("run_id", "outputs_bytes")
SELECT r.id, coalesce(tb.n, 0) + coalesce(vb.n, 0)
FROM runs r
LEFT JOIN (SELECT c.run_id, sum(coalesce(octet_length(t.outputs::text), 0)
                               + coalesce(octet_length(t.error_message), 0)
                               + coalesce(octet_length(t.error_location), 0)) AS n
           FROM runs rr
           JOIN chain_instances c ON c.run_id = rr.id
           JOIN tasks t ON t.chain_instance_id = c.id
           WHERE rr.status = 'running'
             AND (t.outputs IS NOT NULL OR t.error_message IS NOT NULL OR t.error_location IS NOT NULL)
           GROUP BY c.run_id) tb ON tb.run_id = r.id
LEFT JOIN (SELECT v.run_id, sum(octet_length(v.sealed)) AS n
           FROM runs rr
           JOIN run_vaults v ON v.run_id = rr.id
           WHERE rr.status = 'running'
           GROUP BY v.run_id) vb ON vb.run_id = r.id
WHERE r.status = 'running'
ON CONFLICT ("run_id") DO UPDATE SET "outputs_bytes" = excluded."outputs_bytes";

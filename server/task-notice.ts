export const taskNoticeBranches = `
WHEN n.kind='risk' AND t.status='awaiting_approval' AND cardinality(t.pending_paths)>0
  AND EXISTS (SELECT 1 FROM runs r WHERE r.task_id=t.id
    AND n.dedupe_key='risk:'||t.id||':'||r.version
    AND r.result#>>'{candidate,resumeVersion}'=t.version::text)
  THEN true
WHEN n.kind IN ('approval','risk','input_required','ready')
  AND split_part(n.dedupe_key,':',3) ~ '^[0-9]+$'
  AND split_part(n.dedupe_key,':',3)<>t.version::text THEN false
WHEN n.kind IN ('approval','risk','group_received') AND n.task_id IS NOT NULL
  THEN t.status='awaiting_approval'
WHEN n.kind IN ('input_required','group_question')
  THEN coalesce(t.status='awaiting_approval' AND t.question IS NOT NULL
    AND n.dedupe_key IN ('input:'||t.id||':'||t.version,'group:question:'||t.id||':'||t.version),false)
WHEN n.kind IN ('failed','group_failed','interrupted') AND n.task_id IS NOT NULL
  THEN t.status='failed'
WHEN n.kind IN ('ready','group_ready','ci') AND n.task_id IS NOT NULL
  THEN t.status='ready'`;

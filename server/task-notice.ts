const hasQuestion = "jsonb_typeof(t.question->'text')='string' AND btrim(t.question->>'text')<>''";

const managerReminders = `SELECT DISTINCT ON (t.id) reminder.id
  FROM notifications reminder
  JOIN tasks t ON t.id=reminder.task_id AND t.status='awaiting_approval'
  CROSS JOIN LATERAL (SELECT split_part(reminder.dedupe_key,':',3) AS part) parsed
  CROSS JOIN LATERAL (SELECT CASE WHEN parsed.part ~ '^[1-9][0-9]{0,9}$' THEN parsed.part::bigint END AS version) keyed
  WHERE reminder.group_id IS NULL
    AND ((reminder.kind IN ('approval','risk') AND keyed.version<=t.version
      AND reminder.dedupe_key=reminder.kind||':'||t.id||':'||parsed.part)
      OR (reminder.kind='input_required' AND ${hasQuestion}
        AND reminder.dedupe_key='input:'||t.id||':'||t.version))
  ORDER BY t.id,keyed.version DESC,(reminder.kind='input_required') DESC,reminder.id DESC`;

export const taskNoticeBranches = `
WHEN n.task_id IS NOT NULL AND n.kind IN ('approval','risk','input_required')
  THEN n.id IN (${managerReminders})
WHEN n.kind='ready'
  AND split_part(n.dedupe_key,':',3) ~ '^[0-9]+$'
  AND split_part(n.dedupe_key,':',3)<>t.version::text THEN false
WHEN n.kind='group_received' AND n.task_id IS NOT NULL
  THEN t.status='awaiting_approval'
WHEN n.kind='group_question'
  THEN coalesce(t.status='awaiting_approval' AND ${hasQuestion}
    AND n.dedupe_key='group:question:'||t.id||':'||t.version,false)
WHEN n.kind IN ('failed','group_failed','interrupted') AND n.task_id IS NOT NULL
  THEN t.status='failed'
WHEN n.kind IN ('ready','group_ready','ci') AND n.task_id IS NOT NULL
  THEN t.status='ready'`;

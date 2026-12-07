ALTER TABLE tech_kpi_tech_request
  ADD COLUMN intake jsonb,
  ADD COLUMN queue_owner_id text REFERENCES "user"(id) ON DELETE SET NULL,
  ADD COLUMN product_approved_at timestamptz,
  ADD COLUMN helpdesk_tool_id uuid,
  ADD COLUMN approval_department_id uuid REFERENCES tech_kpi_department(id),
  ADD COLUMN department_approved_at timestamptz,
  DROP CONSTRAINT tech_kpi_tech_request_status,
  DROP CONSTRAINT tech_kpi_tech_request_reviewed;
--> statement-breakpoint
ALTER TABLE tech_kpi_tech_request
  ADD CONSTRAINT tech_kpi_tech_request_status
    CHECK (status IN ('new', 'forwarded', 'assigned', 'declined', 'answered', 'closed')),
  ADD CONSTRAINT tech_kpi_tech_request_reviewed
    CHECK ((status IN ('new', 'forwarded', 'answered', 'closed')) = (reviewed_at IS NULL));
--> statement-breakpoint
UPDATE tech_kpi_tech_request AS ticket
SET intake = jsonb_build_object('key', kinds.subtype, 'category', kinds.category, 'label', kinds.label, 'help', '', 'queue', kinds.queue, 'active', true),
    queue_owner_id = (
      SELECT person.id FROM "user" AS person
      LEFT JOIN tech_kpi_member_profile AS profile ON profile.user_id = person.id
      WHERE person.role = CASE WHEN ticket.status = 'forwarded' OR kinds.queue = 'tech' THEN 'tech_lead' ELSE 'project_manager' END
        AND person.banned IS NOT TRUE AND profile.is_active IS NOT FALSE
      ORDER BY person.id LIMIT 1
    )
FROM (VALUES
  ('feature', 'r_feature', 'request', 'New feature', 'product'),
  ('tool', 'r_tool', 'request', 'New tool', 'product'),
  ('change', 'r_change', 'request', 'Change or enhancement', 'product'),
  ('problem', 'c_bug', 'complaint', 'Something is broken', 'tech'),
  ('data', 'r_data', 'request', 'Data or report', 'tech'),
  ('access', 'r_access_tool', 'request', 'Tool access', 'tech'),
  ('other', 'q_other', 'query', 'Other question', 'product')
) AS kinds(legacy_kind, subtype, category, label, queue)
WHERE ticket.category = kinds.legacy_kind;

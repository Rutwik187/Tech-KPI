ALTER TABLE tech_kpi_tech_request ADD COLUMN team_approval_status text;
--> statement-breakpoint
ALTER TABLE tech_kpi_tech_request ADD CONSTRAINT tech_kpi_tech_request_team_approval CHECK (
  team_approval_status = 'approved'
  OR (team_approval_status = 'pending' AND status = 'new' AND queue_owner_id IS NULL)
  OR (team_approval_status = 'declined' AND status = 'declined')
);

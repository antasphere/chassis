ALTER TABLE "projects" ADD COLUMN "slug" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "hub_team_id" text;--> statement-breakpoint
ALTER TABLE "workspace_teams" ADD COLUMN "kind" text DEFAULT 'team' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_teams" ADD COLUMN "project_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "projects_workspace_slug_uniq" ON "projects" USING btree ("workspace_id","slug") WHERE "projects"."slug" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "projects_hub_team_uniq" ON "projects" USING btree ("hub_team_id") WHERE "projects"."hub_team_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "workspace_teams_workspace_project_key_idx" ON "workspace_teams" USING btree ("workspace_id","project_key") WHERE "workspace_teams"."project_key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_teams" ADD CONSTRAINT "workspace_teams_kind_check" CHECK ("workspace_teams"."kind" IN ('team', 'project'));--> statement-breakpoint
ALTER TABLE "workspace_teams" ADD CONSTRAINT "workspace_teams_project_key_check" CHECK (("workspace_teams"."kind" = 'project') = ("workspace_teams"."project_key" IS NOT NULL));
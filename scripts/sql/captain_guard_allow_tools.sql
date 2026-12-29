-- DSH external-tool gateway: initial captain_guard_allow_tools seed (20 rows; includes compress).
-- Run ONLY when this table is absent. install-tools-db.mjs enforces table-level
-- existence, wraps this file in a transaction, and never seeds an existing table.
CREATE TABLE captain_guard_allow_tools (
  tool TEXT PRIMARY KEY,
  ordinal INTEGER NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}'
);
INSERT INTO captain_guard_allow_tools (tool, ordinal, description, metadata_json) VALUES
  ('agent_teams_create', 10, 'AgentTeams: create team', '{}'),
  ('agent_teams_approve', 20, 'AgentTeams: approve plan', '{}'),
  ('agent_teams_edit_plan', 30, 'AgentTeams: edit plan', '{}'),
  ('agent_teams_add_member', 40, 'AgentTeams: add member', '{}'),
  ('agent_teams_remove_member', 50, 'AgentTeams: remove member', '{}'),
  ('agent_teams_create_task', 60, 'AgentTeams: create task', '{}'),
  ('agent_teams_reassign_task', 70, 'AgentTeams: reassign task', '{}'),
  ('agent_teams_claim_task', 80, 'AgentTeams: claim task', '{}'),
  ('agent_teams_update_task', 90, 'AgentTeams: update task', '{}'),
  ('agent_teams_amend_task', 100, 'AgentTeams: amend task', '{}'),
  ('agent_teams_send_message', 110, 'AgentTeams: send message', '{}'),
  ('agent_teams_status', 120, 'AgentTeams: team status and diagnostics', '{}'),
  ('agent_teams_resume', 130, 'AgentTeams: resume member', '{}'),
  ('agent_teams_delete', 140, 'AgentTeams: delete team', '{}'),
  ('ask_user_question', 150, 'Ask the user a question', '{}'),
  ('present', 160, 'Present deliverables', '{}'),
  ('todo_write', 170, 'Update task checklist', '{}'),
  ('skill', 180, 'Load a skill', '{}'),
  ('external_tool', 190, 'Query/run the registered external tool gateway (user-approved)', '{}'),
  ('compress', 200, 'Context compression (model self-maintenance)', '{}');

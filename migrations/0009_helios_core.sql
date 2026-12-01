-- Helios Core Persistence Schema (D1 / SQLite)
-- Idempotent DDL matching worker/database/helios-schema.ts verbatim (22 tables + indexes)

CREATE TABLE IF NOT EXISTS `helios_projects` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`linked_app_id` text,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`description` text NOT NULL DEFAULT '',
	`project_type` text NOT NULL DEFAULT 'react_vite',
	`status` text NOT NULL DEFAULT 'active',
	`current_sdlc_stage` text NOT NULL DEFAULT 'intake',
	`default_harness` text NOT NULL DEFAULT 'cloudflare_think',
	`team_id` text,
	`cost_policy_json` text,
	`data_governance_json` text,
	`metadata_json` text,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP,
	`archived_at` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_projects_user_idx` ON `helios_projects` (`user_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `helios_projects_user_slug_idx` ON `helios_projects` (`user_id`, `slug`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_projects_status_idx` ON `helios_projects` (`status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_projects_updated_at_idx` ON `helios_projects` (`updated_at`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_repositories` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`provider` text NOT NULL DEFAULT 'github',
	`owner` text NOT NULL,
	`name` text NOT NULL,
	`full_name` text NOT NULL,
	`default_branch` text NOT NULL DEFAULT 'main',
	`active_branch` text NOT NULL DEFAULT 'main',
	`visibility` text NOT NULL DEFAULT 'private',
	`html_url` text NOT NULL,
	`clone_url` text,
	`installation_id` integer,
	`external_repo_id` integer,
	`last_commit_sha` text,
	`last_synced_at` integer,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_repositories_project_idx` ON `helios_repositories` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_repositories_user_idx` ON `helios_repositories` (`user_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `helios_repositories_user_fullname_idx` ON `helios_repositories` (`user_id`, `full_name`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_agents` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`role_id` text NOT NULL,
	`is_custom` integer NOT NULL DEFAULT false,
	`name` text NOT NULL,
	`description` text NOT NULL DEFAULT '',
	`system_instructions` text NOT NULL,
	`model_requirements_json` text NOT NULL,
	`harness_preference` text NOT NULL DEFAULT 'cloudflare_think',
	`fallback_harnesses_json` text NOT NULL DEFAULT '[]',
	`allowed_tools_json` text NOT NULL DEFAULT '[]',
	`mcp_server_allowlist_json` text NOT NULL DEFAULT '[]',
	`workspace_permissions` text NOT NULL DEFAULT 'read_write_branch',
	`max_execution_steps` integer NOT NULL DEFAULT 40,
	`token_budget` integer NOT NULL DEFAULT 120000,
	`retry_budget` integer NOT NULL DEFAULT 3,
	`input_schema_json` text NOT NULL DEFAULT '{}',
	`output_schema_json` text NOT NULL DEFAULT '{}',
	`approval_requirements_json` text NOT NULL,
	`enabled` integer NOT NULL DEFAULT true,
	`version` integer NOT NULL DEFAULT 1,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_agents_user_idx` ON `helios_agents` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_agents_role_idx` ON `helios_agents` (`role_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_agents_enabled_idx` ON `helios_agents` (`enabled`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_agent_teams` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text NOT NULL DEFAULT '',
	`members_json` text NOT NULL,
	`coordination_mode` text NOT NULL DEFAULT 'dag_parallel',
	`max_concurrent_agents` integer NOT NULL DEFAULT 4,
	`default_harness` text NOT NULL DEFAULT 'cloudflare_think',
	`is_default` integer NOT NULL DEFAULT false,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_agent_teams_user_idx` ON `helios_agent_teams` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_agent_teams_user_default_idx` ON `helios_agent_teams` (`user_id`, `is_default`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`parent_task_id` text,
	`title` text NOT NULL,
	`description` text NOT NULL DEFAULT '',
	`sdlc_stage` text NOT NULL DEFAULT 'intake',
	`state` text NOT NULL DEFAULT 'DRAFT',
	`priority` integer NOT NULL DEFAULT 50,
	`assigned_agent_id` text,
	`assigned_role_id` text,
	`harness` text,
	`input_payload_json` text NOT NULL DEFAULT '{}',
	`output_payload_json` text,
	`verification_evidence_json` text,
	`retry_count` integer NOT NULL DEFAULT 0,
	`max_retries` integer NOT NULL DEFAULT 3,
	`token_budget` integer,
	`tokens_used` integer NOT NULL DEFAULT 0,
	`waiting_reason` text,
	`resume_after` integer,
	`error_message` text,
	`position_x` real,
	`position_y` real,
	`started_at` integer,
	`completed_at` integer,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`assigned_agent_id`) REFERENCES `helios_agents`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_tasks_project_idx` ON `helios_tasks` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_tasks_user_idx` ON `helios_tasks` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_tasks_project_state_idx` ON `helios_tasks` (`project_id`, `state`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_tasks_project_stage_idx` ON `helios_tasks` (`project_id`, `sdlc_stage`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_tasks_resume_after_idx` ON `helios_tasks` (`resume_after`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_task_dependencies` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`task_id` text NOT NULL,
	`depends_on_task_id` text NOT NULL,
	`dependency_type` text NOT NULL DEFAULT 'finish_to_start',
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `helios_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`depends_on_task_id`) REFERENCES `helios_tasks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_task_deps_project_idx` ON `helios_task_dependencies` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_task_deps_task_idx` ON `helios_task_dependencies` (`task_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_task_deps_depends_on_idx` ON `helios_task_dependencies` (`depends_on_task_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `helios_task_deps_unique_idx` ON `helios_task_dependencies` (`task_id`, `depends_on_task_id`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_agent_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`project_id` text NOT NULL,
	`task_id` text,
	`agent_id` text,
	`role_id` text NOT NULL,
	`harness` text NOT NULL,
	`status` text NOT NULL DEFAULT 'idle',
	`current_step` integer NOT NULL DEFAULT 0,
	`max_steps` integer NOT NULL DEFAULT 40,
	`tokens_used` integer NOT NULL DEFAULT 0,
	`token_budget` integer NOT NULL DEFAULT 120000,
	`retries_used` integer NOT NULL DEFAULT 0,
	`retry_budget` integer NOT NULL DEFAULT 3,
	`active_provider_id` text,
	`active_model_id` text,
	`checkpoint_id` text,
	`checkpoint_payload_json` text,
	`durable_object_id` text,
	`sandbox_session_id` text,
	`last_error` text,
	`started_at` integer DEFAULT CURRENT_TIMESTAMP,
	`last_heartbeat_at` integer DEFAULT CURRENT_TIMESTAMP,
	`completed_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `helios_tasks`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`agent_id`) REFERENCES `helios_agents`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_agent_sessions_user_idx` ON `helios_agent_sessions` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_agent_sessions_project_idx` ON `helios_agent_sessions` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_agent_sessions_task_idx` ON `helios_agent_sessions` (`task_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_agent_sessions_status_idx` ON `helios_agent_sessions` (`status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_agent_sessions_heartbeat_idx` ON `helios_agent_sessions` (`last_heartbeat_at`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_events` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`task_id` text,
	`session_id` text,
	`workflow_instance_id` text,
	`event_type` text NOT NULL,
	`actor_type` text NOT NULL DEFAULT 'system',
	`actor_id` text,
	`from_state` text,
	`to_state` text,
	`payload_json` text NOT NULL DEFAULT '{}',
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `helios_tasks`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`session_id`) REFERENCES `helios_agent_sessions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_events_project_idx` ON `helios_events` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_events_user_idx` ON `helios_events` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_events_task_idx` ON `helios_events` (`task_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_events_session_idx` ON `helios_events` (`session_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_events_type_idx` ON `helios_events` (`event_type`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_events_created_at_idx` ON `helios_events` (`created_at`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`task_id` text,
	`session_id` text,
	`action_type` text NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`requested_by` text NOT NULL,
	`status` text NOT NULL DEFAULT 'pending',
	`risk_level` text NOT NULL DEFAULT 'medium',
	`diff_summary` text,
	`payload_json` text NOT NULL DEFAULT '{}',
	`decided_by` text,
	`decision_comment` text,
	`expires_at` integer,
	`decided_at` integer,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `helios_tasks`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`session_id`) REFERENCES `helios_agent_sessions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_approvals_project_idx` ON `helios_approvals` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_approvals_user_idx` ON `helios_approvals` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_approvals_status_idx` ON `helios_approvals` (`status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_approvals_user_status_idx` ON `helios_approvals` (`user_id`, `status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_approvals_expires_at_idx` ON `helios_approvals` (`expires_at`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_model_providers` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`provider_id` text NOT NULL,
	`display_name` text NOT NULL,
	`base_url` text NOT NULL,
	`classification` text NOT NULL DEFAULT 'permanent_recurring',
	`free_eligible` integer NOT NULL DEFAULT true,
	`requires_payment_method` integer NOT NULL DEFAULT false,
	`prototyping_only` integer NOT NULL DEFAULT false,
	`requires_non_eea_consent` integer NOT NULL DEFAULT false,
	`secret_ref_id` text,
	`quota_policy_json` text,
	`circuit_state` text NOT NULL DEFAULT 'closed',
	`consecutive_failures` integer NOT NULL DEFAULT 0,
	`cooldown_until` integer,
	`enabled` integer NOT NULL DEFAULT true,
	`priority` integer NOT NULL DEFAULT 100,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_model_providers_user_idx` ON `helios_model_providers` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_model_providers_provider_idx` ON `helios_model_providers` (`provider_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `helios_model_providers_user_provider_idx` ON `helios_model_providers` (`user_id`, `provider_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_model_providers_enabled_idx` ON `helios_model_providers` (`enabled`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_model_profiles` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_record_id` text,
	`provider_id` text NOT NULL,
	`model_id` text NOT NULL,
	`display_name` text NOT NULL,
	`classification` text NOT NULL DEFAULT 'permanent_recurring',
	`free_eligible` integer NOT NULL DEFAULT true,
	`context_window` integer NOT NULL,
	`max_output_tokens` integer NOT NULL,
	`supports_tool_calls` integer NOT NULL DEFAULT false,
	`supports_structured_output` integer NOT NULL DEFAULT false,
	`supports_streaming` integer NOT NULL DEFAULT true,
	`supports_vision` integer NOT NULL DEFAULT false,
	`supports_reasoning` integer NOT NULL DEFAULT false,
	`categories_json` text NOT NULL DEFAULT '[]',
	`quality_tier` text NOT NULL DEFAULT 'balanced',
	`latency_tier` text NOT NULL DEFAULT 'standard',
	`max_recommended_prompt_tokens` integer,
	`neurons_per_million_input` real,
	`neurons_per_million_output` real,
	`requires_free_suffix` integer NOT NULL DEFAULT false,
	`requires_non_eea_consent` integer NOT NULL DEFAULT false,
	`prototyping_only` integer NOT NULL DEFAULT false,
	`data_retention_policy` text NOT NULL DEFAULT 'unknown',
	`enabled` integer NOT NULL DEFAULT true,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`provider_record_id`) REFERENCES `helios_model_providers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_model_profiles_provider_idx` ON `helios_model_profiles` (`provider_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_model_profiles_model_idx` ON `helios_model_profiles` (`model_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `helios_model_profiles_provider_model_idx` ON `helios_model_profiles` (`provider_id`, `model_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_model_profiles_free_idx` ON `helios_model_profiles` (`free_eligible`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_model_profiles_enabled_idx` ON `helios_model_profiles` (`enabled`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_quota_reservations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`project_id` text,
	`task_id` text,
	`provider_id` text NOT NULL,
	`model_id` text NOT NULL,
	`estimated_input_tokens` integer NOT NULL DEFAULT 0,
	`estimated_output_tokens` integer NOT NULL DEFAULT 0,
	`estimated_neurons` real,
	`actual_input_tokens` integer,
	`actual_output_tokens` integer,
	`actual_neurons` real,
	`status` text NOT NULL DEFAULT 'reserved',
	`reserved_at` integer DEFAULT CURRENT_TIMESTAMP,
	`expires_at` integer NOT NULL,
	`settled_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`task_id`) REFERENCES `helios_tasks`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_quota_reservations_user_idx` ON `helios_quota_reservations` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_quota_reservations_provider_idx` ON `helios_quota_reservations` (`provider_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_quota_reservations_status_idx` ON `helios_quota_reservations` (`status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_quota_reservations_provider_status_idx` ON `helios_quota_reservations` (`provider_id`, `status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_quota_reservations_expires_idx` ON `helios_quota_reservations` (`expires_at`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_usage_records` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`project_id` text,
	`task_id` text,
	`provider_id` text NOT NULL,
	`model_id` text,
	`source` text NOT NULL DEFAULT 'local_estimate',
	`window` text NOT NULL DEFAULT 'day',
	`window_start` integer NOT NULL,
	`window_end` integer NOT NULL,
	`requests_used` integer NOT NULL DEFAULT 0,
	`requests_limit` integer,
	`input_tokens_used` integer NOT NULL DEFAULT 0,
	`output_tokens_used` integer NOT NULL DEFAULT 0,
	`tokens_limit` integer,
	`neurons_used` real,
	`neurons_limit` real,
	`compute_seconds_used` real,
	`compute_credit_usd_used` real,
	`compute_credit_usd_limit` real,
	`estimated_out_of_pocket_usd` real NOT NULL DEFAULT 0,
	`raw_headers_json` text,
	`captured_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`task_id`) REFERENCES `helios_tasks`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_usage_records_user_idx` ON `helios_usage_records` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_usage_records_project_idx` ON `helios_usage_records` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_usage_records_provider_idx` ON `helios_usage_records` (`provider_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_usage_records_window_idx` ON `helios_usage_records` (`provider_id`, `window`, `window_start`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_usage_records_captured_idx` ON `helios_usage_records` (`captured_at`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_execution_providers` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`provider_id` text NOT NULL,
	`display_name` text NOT NULL,
	`classification` text NOT NULL DEFAULT 'permanent_recurring',
	`free_eligible` integer NOT NULL DEFAULT true,
	`requires_payment_method` integer NOT NULL DEFAULT false,
	`endpoint_url` text,
	`secret_ref_id` text,
	`monthly_credit_usd` real NOT NULL DEFAULT 0,
	`workspace_spend_limit_usd` real NOT NULL DEFAULT 0,
	`workspace_budget_usd` real NOT NULL DEFAULT 0,
	`max_concurrent_sandboxes` integer NOT NULL DEFAULT 3,
	`default_timeout_seconds` integer NOT NULL DEFAULT 900,
	`supported_project_types_json` text NOT NULL DEFAULT '[]',
	`enabled` integer NOT NULL DEFAULT true,
	`status` text NOT NULL DEFAULT 'active',
	`last_health_check_at` integer,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_exec_providers_user_idx` ON `helios_execution_providers` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_exec_providers_provider_idx` ON `helios_execution_providers` (`provider_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `helios_exec_providers_user_provider_idx` ON `helios_execution_providers` (`user_id`, `provider_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_exec_providers_enabled_idx` ON `helios_execution_providers` (`enabled`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`project_type` text NOT NULL,
	`repo_full_name` text,
	`branch_name` text NOT NULL DEFAULT 'main',
	`base_commit_sha` text,
	`working_directory` text NOT NULL DEFAULT '/workspace',
	`image_tag` text,
	`external_sandbox_id` text,
	`status` text NOT NULL DEFAULT 'provisioning',
	`preview_tier` text,
	`preview_url` text,
	`opencode_endpoint` text,
	`cpu_limit` real NOT NULL DEFAULT 2,
	`memory_limit_mib` integer NOT NULL DEFAULT 2048,
	`disk_limit_mib` integer NOT NULL DEFAULT 8192,
	`timeout_seconds` integer NOT NULL DEFAULT 900,
	`network_policy` text NOT NULL DEFAULT 'package_registries_only',
	`compute_seconds_used` real NOT NULL DEFAULT 0,
	`estimated_credit_usd` real NOT NULL DEFAULT 0,
	`last_activity_at` integer DEFAULT CURRENT_TIMESTAMP,
	`expires_at` integer,
	`terminated_at` integer,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_workspaces_project_idx` ON `helios_workspaces` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_workspaces_user_idx` ON `helios_workspaces` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_workspaces_provider_idx` ON `helios_workspaces` (`provider_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_workspaces_status_idx` ON `helios_workspaces` (`status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_workspaces_expires_idx` ON `helios_workspaces` (`expires_at`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_build_results` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`task_id` text,
	`workspace_id` text,
	`check_type` text NOT NULL,
	`command` text NOT NULL,
	`status` text NOT NULL,
	`exit_code` integer NOT NULL,
	`duration_ms` integer NOT NULL DEFAULT 0,
	`stdout_excerpt` text,
	`stderr_excerpt` text,
	`artifact_ref` text,
	`commit_sha` text,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `helios_tasks`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`workspace_id`) REFERENCES `helios_workspaces`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_build_results_project_idx` ON `helios_build_results` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_build_results_task_idx` ON `helios_build_results` (`task_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_build_results_type_idx` ON `helios_build_results` (`check_type`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_build_results_status_idx` ON `helios_build_results` (`status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_build_results_created_idx` ON `helios_build_results` (`created_at`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_test_results` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`task_id` text,
	`workspace_id` text,
	`suite_name` text NOT NULL,
	`runner` text NOT NULL,
	`command` text NOT NULL,
	`status` text NOT NULL,
	`total_tests` integer NOT NULL DEFAULT 0,
	`passed_tests` integer NOT NULL DEFAULT 0,
	`failed_tests` integer NOT NULL DEFAULT 0,
	`skipped_tests` integer NOT NULL DEFAULT 0,
	`duration_ms` integer NOT NULL DEFAULT 0,
	`coverage_percent` real,
	`report_json` text,
	`stdout_excerpt` text,
	`commit_sha` text,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `helios_tasks`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`workspace_id`) REFERENCES `helios_workspaces`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_test_results_project_idx` ON `helios_test_results` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_test_results_task_idx` ON `helios_test_results` (`task_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_test_results_status_idx` ON `helios_test_results` (`status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_test_results_created_idx` ON `helios_test_results` (`created_at`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_review_findings` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`task_id` text,
	`reviewer_agent_id` text,
	`review_type` text NOT NULL,
	`severity` text NOT NULL DEFAULT 'medium',
	`status` text NOT NULL DEFAULT 'open',
	`file_path` text,
	`line_start` integer,
	`line_end` integer,
	`rule_id` text,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`recommendation` text,
	`resolved_by` text,
	`resolved_at` integer,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `helios_tasks`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`reviewer_agent_id`) REFERENCES `helios_agents`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_review_findings_project_idx` ON `helios_review_findings` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_review_findings_task_idx` ON `helios_review_findings` (`task_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_review_findings_project_status_idx` ON `helios_review_findings` (`project_id`, `status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_review_findings_severity_idx` ON `helios_review_findings` (`severity`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_deployments` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`target` text NOT NULL,
	`project_type` text NOT NULL,
	`status` text NOT NULL DEFAULT 'pending',
	`environment` text NOT NULL DEFAULT 'preview',
	`commit_sha` text,
	`branch_name` text,
	`deployment_url` text,
	`external_deployment_id` text,
	`compatibility_report_json` text,
	`verification_evidence_json` text,
	`approval_id` text,
	`logs_summary` text,
	`error_message` text,
	`deployed_at` integer,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`approval_id`) REFERENCES `helios_approvals`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_deployments_project_idx` ON `helios_deployments` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_deployments_user_idx` ON `helios_deployments` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_deployments_status_idx` ON `helios_deployments` (`status`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_deployments_target_idx` ON `helios_deployments` (`target`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_deployments_created_idx` ON `helios_deployments` (`created_at`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_mcp_servers` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`project_id` text,
	`name` text NOT NULL,
	`description` text NOT NULL DEFAULT '',
	`transport` text NOT NULL DEFAULT 'streamable_http',
	`endpoint_url` text,
	`command` text,
	`auth_type` text NOT NULL DEFAULT 'none',
	`secret_ref_id` text,
	`permissions_json` text NOT NULL DEFAULT '["read_only"]',
	`agent_role_allowlist_json` text NOT NULL DEFAULT '[]',
	`allowed_tools_json` text NOT NULL DEFAULT '[]',
	`denied_tools_json` text NOT NULL DEFAULT '[]',
	`capabilities_json` text NOT NULL DEFAULT '[]',
	`requires_approval` integer NOT NULL DEFAULT true,
	`free_only_approved` integer NOT NULL DEFAULT true,
	`timeout_ms` integer NOT NULL DEFAULT 30000,
	`status` text NOT NULL DEFAULT 'active',
	`last_health_check_at` integer,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_mcp_servers_user_idx` ON `helios_mcp_servers` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_mcp_servers_project_idx` ON `helios_mcp_servers` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_mcp_servers_status_idx` ON `helios_mcp_servers` (`status`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `helios_mcp_servers_user_name_idx` ON `helios_mcp_servers` (`user_id`, `name`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_audit_records` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`project_id` text,
	`task_id` text,
	`category` text NOT NULL,
	`action` text NOT NULL,
	`actor_type` text NOT NULL,
	`actor_id` text,
	`resource_type` text NOT NULL,
	`resource_id` text,
	`outcome` text NOT NULL,
	`severity` text NOT NULL DEFAULT 'info',
	`summary` text NOT NULL,
	`metadata_json` text NOT NULL DEFAULT '{}',
	`ip_address` text,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`task_id`) REFERENCES `helios_tasks`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_audit_records_user_idx` ON `helios_audit_records` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_audit_records_project_idx` ON `helios_audit_records` (`project_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_audit_records_category_idx` ON `helios_audit_records` (`category`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_audit_records_severity_idx` ON `helios_audit_records` (`severity`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_audit_records_created_idx` ON `helios_audit_records` (`created_at`);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `helios_cost_controls` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`scope` text NOT NULL DEFAULT 'user',
	`project_id` text,
	`free_only` integer NOT NULL DEFAULT true,
	`allow_paid_models` integer NOT NULL DEFAULT false,
	`allow_paid_fallback` integer NOT NULL DEFAULT false,
	`allow_automatic_upgrades` integer NOT NULL DEFAULT false,
	`max_out_of_pocket_spend_usd` real NOT NULL DEFAULT 0,
	`profile_name` text NOT NULL DEFAULT 'free_only',
	`policy_json` text NOT NULL,
	`kill_switch_json` text NOT NULL,
	`data_governance_json` text NOT NULL,
	`updated_by` text,
	`created_at` integer DEFAULT CURRENT_TIMESTAMP,
	`updated_at` integer DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`project_id`) REFERENCES `helios_projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_cost_controls_user_idx` ON `helios_cost_controls` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `helios_cost_controls_project_idx` ON `helios_cost_controls` (`project_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `helios_cost_controls_scope_idx` ON `helios_cost_controls` (`scope`, `user_id`, `project_id`);

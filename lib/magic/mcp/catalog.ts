// Catalogue of Magic MCP tools, used by the Claude connector page, the help
// docs and (from Stage 2) the MCP server's tool discovery. `stage` says when a
// tool becomes operational; until then it is NOT advertised to Claude, so we
// never present a simulated operation as a real one.
//
// Pure data: safe for client and server code.

export type ToolSensitivity = "read" | "write" | "sensitive";

export type MagicToolInfo = {
  name: string;
  family: string;
  summary: string;
  stage: number;
  /** "sensitive" tools return a plan and require an approval before executing. */
  sensitivity: ToolSensitivity;
};

const t = (
  name: string,
  family: string,
  stage: number,
  sensitivity: ToolSensitivity,
  summary: string
): MagicToolInfo => ({ name, family, stage, sensitivity, summary });

export const MAGIC_TOOLS: readonly MagicToolInfo[] = [
  // Onboarding — "Run Magic"
  t("magic_start", "Onboarding", 2, "write", "Start (or resume) setting up a new website. Use when the user says “Run Magic”."),
  t("magic_get_onboarding_status", "Onboarding", 2, "read", "Show the current onboarding question and answers so far."),
  t("magic_update_requirements", "Onboarding", 2, "write", "Save the user's answers about what they want to build."),
  t("magic_get_connection_links", "Onboarding", 2, "read", "Links for the user to connect GitHub, Vercel, Supabase and Resend."),
  t("magic_resume_setup", "Onboarding", 6, "write", "Continue a setup that was paused or stopped by a problem."),
  // Projects — "Magic Context", "Magic Status"
  t("magic_list_projects", "Projects", 2, "read", "List the user's websites and their status."),
  t("magic_create_project", "Projects", 2, "write", "Create a new website project."),
  t("magic_get_project", "Projects", 2, "read", "Get one website's details."),
  t("magic_get_project_context", "Projects", 2, "read", "Load everything Claude needs to keep working on a website."),
  t("magic_get_project_architecture", "Projects", 2, "read", "Describe the website's technical architecture."),
  t("magic_update_project_context", "Projects", 2, "write", "Record decisions, known issues and outstanding tasks."),
  // Infrastructure — "Run Magic", "Magic Check"
  t("magic_plan_setup", "Infrastructure", 2, "read", "Show which accounts and services the website needs, and why."),
  t("magic_execute_setup", "Infrastructure", 6, "write", "Start the automatic setup after the user agrees to the plan (costly steps still ask for approval)."),
  t("magic_get_setup_status", "Infrastructure", 6, "read", "Progress of the setup workflow."),
  t("magic_check_connections", "Infrastructure", 3, "read", "Check which provider accounts are connected and healthy."),
  t("magic_get_infrastructure", "Infrastructure", 4, "read", "List the website's repository, hosting, database and email resources."),
  t("magic_verify_infrastructure", "Infrastructure", 6, "read", "Verify every resource is reachable and correctly linked."),
  // Development — "Magic Deploy"
  t("magic_get_repository", "Development", 3, "read", "The website's GitHub repository and recent commits."),
  t("magic_create_repository", "Development", 3, "write", "Create the website's private GitHub repository with the starter code and project docs."),
  t("magic_create_hosting", "Development", 4, "write", "Put the website on Vercel: create the project linked to its GitHub repository and publish it."),
  t("magic_get_deployment_status", "Development", 4, "read", "Latest deployments and whether the website is live."),
  t("magic_deploy", "Development", 4, "write", "Deploy the latest code."),
  t("magic_get_build_logs", "Development", 4, "read", "Build logs for a deployment (secrets redacted)."),
  t("magic_get_runtime_errors", "Development", 8, "read", "Recent runtime errors."),
  t("magic_rollback_deployment", "Development", 8, "sensitive", "Roll back to a previous deployment (requires approval)."),
  // Database
  t("magic_get_database", "Database", 5, "read", "The website's Supabase database and how far its setup has got."),
  t("magic_create_database", "Database", 5, "write", "Ask the user to approve creating the website's Supabase database (shows the cost first); continues an approved setup."),
  t("magic_get_database_schema", "Database", 5, "read", "Tables, columns and security policies."),
  t("magic_plan_migration", "Database", 5, "write", "Propose a database change: Magic reviews the SQL and asks the user to approve it before it runs."),
  t("magic_get_approval", "Database", 5, "read", "Whether the user has approved a request, and what happened when it ran."),
  t("magic_check_database_security", "Database", 5, "read", "Check row-level security on every table."),
  t("magic_get_database_health", "Database", 8, "read", "Database status and usage."),
  // Domains — "Magic Domain" (Vercel-first)
  t("magic_detect_dns_provider", "Domains", 2, "read", "Find out where a domain's DNS is hosted today."),
  t("magic_check_domain_availability", "Domains", 7, "read", "Check whether a domain can be registered through Vercel, and its price."),
  t("magic_connect_domain", "Domains", 7, "write", "Connect a domain the user owns to the website on Vercel and show the exact DNS records to add."),
  t("magic_check_dns", "Domains", 7, "read", "Check DNS records, propagation and the SSL certificate."),
  t("magic_plan_nameserver_migration", "Domains", 8.5, "read", "Snapshot existing DNS records and plan an optional move to Vercel nameservers (or check one that happened)."),
  t("magic_prepare_dns_move", "Domains", 8.5, "sensitive", "Ask the user to approve copying the domain's records to Vercel DNS before they switch nameservers."),
  t("magic_replace_dns_records", "Domains", 8.5, "sensitive", "Ask the user to approve replacing DNS records on Vercel DNS that block the website's addresses."),
  t("magic_configure_redirects", "Domains", 8.5, "sensitive", "Choose the main address; www ↔ apex redirects to it (approval required)."),
  // Email — "Magic Email"
  t("magic_configure_email", "Email", 7, "write", "Register the sending domain with Resend, add its DNS records on Vercel DNS, and finish email setup once verified."),
  t("magic_verify_email_domain", "Email", 7, "read", "Check SPF, DKIM and DMARC and show any records still missing."),
  t("magic_send_test_email", "Email", 7, "write", "Send a test email to the account owner."),
  // Maintenance — "Magic Check/Fix/Backup/Restore/Secure/Costs/Explain"
  t("magic_health_check", "Maintenance", 8, "read", "Run a health check across every connected service."),
  t("magic_diagnose", "Maintenance", 8, "read", "Diagnose a reported problem."),
  t("magic_plan_repair", "Maintenance", 8, "read", "Propose a repair plan."),
  t("magic_execute_repair", "Maintenance", 8, "sensitive", "Carry out an approved repair plan."),
  t("magic_create_backup", "Maintenance", 8.5, "write", "Save a configuration snapshot (domains, DNS, setting names, live version, commit, tables)."),
  t("magic_list_backups", "Maintenance", 8.5, "read", "List configuration snapshots and the database's Supabase backups."),
  t("magic_plan_restore", "Maintenance", 8.5, "read", "Every way back (code, database, settings) and what each takes."),
  t("magic_restore_database", "Maintenance", 8.5, "sensitive", "Ask the user to approve restoring the database to an earlier moment (point-in-time recovery)."),
  t("magic_get_costs", "Maintenance", 8.5, "read", "Costs the providers actually report (never estimated)."),
  t("magic_security_audit", "Maintenance", 8.5, "read", "Audit security settings across services."),
  // Account & payments (Stage 9)
  t("magic_get_billing", "Account", 9, "read", "The workspace's Magic plan, its limits, what it includes and this month's usage."),
  t("magic_get_payments_status", "Payments", 9, "read", "Whether a website has Stripe keys set up (mode and account name, never the keys) and where to add them."),
];

/** Natural-language entry points and the tools they map to. */
export const MAGIC_COMMANDS: readonly { phrase: string; does: string; tools: string[] }[] = [
  { phrase: "Run Magic", does: "Set up a new website", tools: ["magic_start", "magic_plan_setup", "magic_execute_setup"] },
  { phrase: "Magic Check", does: "Check your infrastructure", tools: ["magic_health_check", "magic_check_connections"] },
  { phrase: "Magic Fix", does: "Diagnose and repair problems", tools: ["magic_diagnose", "magic_plan_repair", "magic_execute_repair"] },
  { phrase: "Magic Deploy", does: "Deploy your changes", tools: ["magic_deploy", "magic_get_deployment_status"] },
  { phrase: "Magic Backup", does: "Back up supported resources", tools: ["magic_create_backup", "magic_list_backups"] },
  { phrase: "Magic Restore", does: "Restore supported resources", tools: ["magic_plan_restore", "magic_rollback_deployment", "magic_restore_database"] },
  { phrase: "Magic Secure", does: "Audit security", tools: ["magic_security_audit", "magic_check_database_security"] },
  { phrase: "Magic Costs", does: "Review costs", tools: ["magic_get_costs", "magic_get_billing"] },
  { phrase: "Magic Payments", does: "Set up Stripe payments", tools: ["magic_get_payments_status"] },
  { phrase: "Magic Domain", does: "Manage domains", tools: ["magic_detect_dns_provider", "magic_connect_domain", "magic_check_dns", "magic_configure_redirects", "magic_plan_nameserver_migration"] },
  { phrase: "Magic Email", does: "Configure emails", tools: ["magic_configure_email", "magic_verify_email_domain"] },
  { phrase: "Magic Clone", does: "Clone a project", tools: ["magic_create_project"] },
  { phrase: "Magic Status", does: "Review all your websites", tools: ["magic_list_projects"] },
  { phrase: "Magic Context", does: "Load a website's context", tools: ["magic_get_project_context"] },
  { phrase: "Magic Explain", does: "Explain technical setup in plain English", tools: ["magic_get_project_architecture"] },
];

export function toolsAvailableAtStage(stage: number): MagicToolInfo[] {
  return MAGIC_TOOLS.filter((tool) => tool.stage <= stage);
}

/** Current build stage of the MCP server. Bumped as stages ship. */
export const MAGIC_MCP_LIVE_STAGE = 9;

/** Display a stage number: 7.5 is "7b" (email, after domains), 8.5 is "8b". */
export function stageLabel(stage: number): string {
  return Number.isInteger(stage) ? String(stage) : `${Math.floor(stage)}b`;
}

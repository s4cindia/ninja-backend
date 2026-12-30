# Root module for the Ninja production environment.
#
# Grows module-call by module-call as each phase of the production rollout
# plan is built and approved, rather than all at once:
#   Phase 2: networking (VPC, subnets, security groups) -- DONE, below
#   Phase 3: secrets, RDS, ElastiCache Redis -- DONE, below
#   Phase 4: ALB + target groups -- DONE, below
#   Phase 5: ECS cluster + backend web/worker services -- DONE, below
#   Phase 6: CloudFront -- DONE, below
#   Phase 8: ACE microservice -- DONE, below (scope narrowed to ACE-only;
#     docling CPU+GPU, zone-detector, training services stay staging-only)
#
# See the Phase 0 audit findings (nothing production-related exists yet --
# this is a clean build) for why there's nothing to `import` here.

# Dedicated production VPC -- deliberately separate from staging's shared
# "s4c-nonprod-vpc" (10.101.0.0/16). 10.102.0.0/16 keeps the same addressing
# scheme without overlapping it or the Control Tower default VPC
# (172.31.0.0/16). Same 2-AZ, public/private-subnet, single-NAT-Gateway
# topology staging actually runs (confirmed via direct AWS audit, not
# assumed) -- not a from-scratch design.
module "networking" {
  source = "../../modules/networking"

  environment          = "production"
  vpc_cidr             = "10.102.0.0/16"
  azs                  = ["ap-south-1a", "ap-south-1b"]
  public_subnet_cidrs  = ["10.102.0.0/24", "10.102.1.0/24"]
  private_subnet_cidrs = ["10.102.10.0/24", "10.102.11.0/24"]
  app_port             = 3000

  alb_https_ingress_enabled = local.api_origin_https_listener
}

# --- Phase 3: data stores + secrets ---
#
# Every secret below is either AWS-managed (RDS master password) or
# Terraform-generated (random_password) -- no human ever types or pastes a
# production secret value anywhere, matching the discipline this project
# already used for the axes4 trial key. The two exceptions are
# ANTHROPIC_API_KEY/GEMINI_API_KEY, which deliberately REUSE staging's
# existing secrets by reference (the user's own decision: same keys in both
# environments) rather than duplicating the value into a new secret that
# could drift out of sync on rotation.

resource "random_password" "jwt_secret" {
  length  = 64
  special = false

  # Regenerating this would invalidate every issued JWT in one shot --
  # require a deliberate `terraform state rm`/import, never an accidental
  # destroy/replace (CodeRabbit catch on PR #643's first version).
  lifecycle {
    prevent_destroy = true
  }
}

resource "random_password" "jwt_refresh_secret" {
  length  = 64
  special = false

  lifecycle {
    prevent_destroy = true
  }
}

resource "random_password" "download_token_secret" {
  length  = 64
  special = false

  lifecycle {
    prevent_destroy = true
  }
}

# ElastiCache AUTH tokens have their own character-set restriction (no
# !, &, #, $, ^, <, >, |), so this can't just reuse a generic random_password
# with `special = true`.
resource "random_password" "redis_auth_token" {
  length           = 64
  special          = true
  override_special = "-_."

  lifecycle {
    prevent_destroy = true
  }
}

module "database" {
  source = "../../modules/database"

  environment        = "production"
  vpc_id             = module.networking.vpc_id
  private_subnet_ids = module.networking.private_subnet_ids
  security_group_id  = module.networking.rds_security_group_id
}

module "redis" {
  source = "../../modules/redis"

  environment        = "production"
  private_subnet_ids = module.networking.private_subnet_ids
  security_group_id  = module.networking.redis_security_group_id
  auth_token         = random_password.redis_auth_token.result
}

# No composed DATABASE_URL/REDIS_URL secret is created here (removed after
# a CodeRabbit catch on PR #643's first version): Phase 5's ECS task
# definition assembles each connection string at container start from
# individually-injected, non-secret pieces (host/port/dbname/username below,
# all plain outputs) plus the one genuinely secret piece per data store
# (RDS: AWS's own managed-secret ARN with a JSON-key selector; Redis: the
# token secret below) -- so no plaintext credential ever has to pass through
# Terraform state as a composed string.

resource "aws_secretsmanager_secret" "jwt_secret" {
  name = "ninja/production/jwt-secret"
  # Explicit (matches the AWS default, but documents intent): a
  # fat-fingered delete is recoverable for 30 days rather than immediate.
  recovery_window_in_days = 30

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_secretsmanager_secret_version" "jwt_secret" {
  secret_id     = aws_secretsmanager_secret.jwt_secret.id
  secret_string = random_password.jwt_secret.result
}

resource "aws_secretsmanager_secret" "jwt_refresh_secret" {
  name                    = "ninja/production/jwt-refresh-secret"
  recovery_window_in_days = 30

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_secretsmanager_secret_version" "jwt_refresh_secret" {
  secret_id     = aws_secretsmanager_secret.jwt_refresh_secret.id
  secret_string = random_password.jwt_refresh_secret.result
}

resource "aws_secretsmanager_secret" "download_token_secret" {
  name                    = "ninja/production/download-token-secret"
  recovery_window_in_days = 30

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_secretsmanager_secret_version" "download_token_secret" {
  secret_id     = aws_secretsmanager_secret.download_token_secret.id
  secret_string = random_password.download_token_secret.result
}

resource "aws_secretsmanager_secret" "redis_auth_token" {
  name                    = "ninja/production/redis-auth-token"
  recovery_window_in_days = 30

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_secretsmanager_secret_version" "redis_auth_token" {
  secret_id     = aws_secretsmanager_secret.redis_auth_token.id
  secret_string = random_password.redis_auth_token.result
}

# Reused (not duplicated) from staging -- per the user's own decision to
# share the same Anthropic/Gemini keys across both environments. Referenced
# by name via data source, not copied into a new secret.
#
# Cross-environment dependency, flagged explicitly (CodeRabbit catch on PR
# #643's first version): production's `terraform plan`/`apply` will FAIL if
# either staging secret is ever renamed or deleted. Keep both retained in
# staging for as long as production depends on them here.
data "aws_secretsmanager_secret" "anthropic" {
  name = "ninja/staging/anthropic"
}

data "aws_secretsmanager_secret" "gemini" {
  name = "ninja/staging/gemini"
}

# --- Phase 4: ALB + target groups ---
module "alb" {
  source = "../../modules/alb"

  environment       = "production"
  vpc_id            = module.networking.vpc_id
  public_subnet_ids = module.networking.public_subnet_ids
  security_group_id = module.networking.alb_security_group_id
  app_port          = 3000
  health_check_path = "/health"

  additional_security_group_ids = module.networking.alb_https_security_group_ids
  https_listener_enabled        = local.api_origin_https_listener
  https_certificate_arn         = local.api_origin_https_listener ? data.aws_ssm_parameter.api_origin_certificate_arn[0].value : null
  http_default_action           = local.alb_http_default_deny ? "deny" : "forward"
}

# --- Phase 5: S3 storage, IAM roles, ECS cluster + web/worker services ---

# Real gap caught designing this phase: no earlier phase created a
# production file-storage bucket. config/index.ts's own S3_BUCKET fallback
# default is literally the STAGING bucket name ("ninja-epub-staging"), so
# this has to exist before the task definitions below can safely reference
# it -- see also Phase 10's planned fail-fast fix for that silent-fallback
# behavior in the app code itself.
module "storage" {
  source = "../../modules/storage"

  environment = "production"
}

# Phase 8 -- own path, not staging's bare /ninja/zone-extractor/... one
# (see the iam module's own comment on the variable this feeds). One
# canonical definition so the IAM grant below and the detector worker's
# own WEIGHTS_SSM_PARAM env var (added in a later, stacked PR) can't
# drift apart -- a path-only mismatch between the two would be swallowed
# non-fatally by zone-detection-cache.service.ts's own error handling.
#
# zone_detector_ecs_service_name/cluster_arn/service_arn feed module
# "iam" below, for yolo-service-scaler.ts's on-demand-scaling grant
# (ecs:UpdateService/DescribeServices/ListTasks/DescribeTasks, called
# from the worker's own task role). Built from aws_ecs_cluster.this's
# own name (that resource has no dependency on module.iam, so
# referencing it here is safe) and a plain literal for the service name
# -- deliberately NOT aws_ecs_service.zone_detector.name
# (zone-detector-service.tf): that resource's task definition takes its
# task_role_arn/execution_role_arn from module.iam, so referencing it
# back from inside module.iam's own block would be a dependency cycle.
# zone-detector-service.tf's own aws_ecs_service.zone_detector.name is
# set to this same local instead, so the two can never drift apart.
locals {
  zone_detector_weights_ssm_param_path = "/ninja/production/zone-extractor/model-weights-path"
  zone_detector_ecs_service_name       = "ninja-production-zone-detector-service"
  zone_detector_cluster_arn            = "arn:aws:ecs:${var.aws_region}:${var.aws_account_id}:cluster/${aws_ecs_cluster.this.name}"
  zone_detector_service_arn            = "arn:aws:ecs:${var.aws_region}:${var.aws_account_id}:service/${aws_ecs_cluster.this.name}/${local.zone_detector_ecs_service_name}"
}

module "iam" {
  source = "../../modules/iam"

  environment                         = "production"
  s3_bucket_arn                       = module.storage.bucket_arn
  zone_detector_weights_ssm_param_arn = "arn:aws:ssm:${var.aws_region}:${var.aws_account_id}:parameter${local.zone_detector_weights_ssm_param_path}"
  zone_detector_cluster_arn           = local.zone_detector_cluster_arn
  zone_detector_service_arn           = local.zone_detector_service_arn
  secret_arns = [
    module.database.master_user_secret_arn,
    aws_secretsmanager_secret.redis_auth_token.arn,
    aws_secretsmanager_secret.jwt_secret.arn,
    aws_secretsmanager_secret.jwt_refresh_secret.arn,
    aws_secretsmanager_secret.download_token_secret.arn,
    data.aws_secretsmanager_secret.anthropic.arn,
    data.aws_secretsmanager_secret.gemini.arn,
  ]
}

resource "aws_ecs_cluster" "this" {
  name = "ninja-production-cluster"

  setting {
    name  = "containerInsights"
    value = "enabled"
  }

  tags = {
    Name = "ninja-production-cluster"
  }
}

# DATABASE_URL/REDIS_URL are composed HERE, at container start, from
# separately-injected plain + secret pieces -- never as a single combined
# value Terraform itself assembles. This is a direct continuation of the
# Phase 3 CodeRabbit-driven redesign (PR #643): the RDS password and Redis
# auth token each flow straight from their own Secrets Manager ARN into the
# container, and this one-line shell wrapper (no Docker image change
# needed -- it overrides the image's own CMD) is what turns them into the
# single connection-string env vars Prisma/ioredis actually read.
#
# Assumption, documented rather than silently relied on: AWS's
# manage_master_user_password-generated RDS password is generated excluding
# URL-breaking characters (", @, /, space) by default, so naive string
# concatenation here is safe without shell-level URL-encoding. Revisit if
# this ever causes a connection failure.
locals {
  app_command = [
    "sh", "-c",
    "export DATABASE_URL=\"postgresql://$DB_USER:$DB_PASSWORD@$DB_HOST:$DB_PORT/$DB_NAME\"; export REDIS_URL=\"rediss://:$REDIS_AUTH_TOKEN@$REDIS_HOST:$REDIS_PORT\"; exec node dist/index.js"
  ]

  app_plain_environment = [
    { name = "DB_HOST", value = module.database.endpoint },
    { name = "DB_PORT", value = tostring(module.database.port) },
    { name = "DB_NAME", value = module.database.db_name },
    { name = "DB_USER", value = module.database.master_username },
    { name = "REDIS_HOST", value = module.redis.primary_endpoint },
    { name = "REDIS_PORT", value = tostring(module.redis.port) },
    # Phase 8 -- the ACE microservice, by its Cloud Map name inside the VPC
    # (http://ace.ninja-production.local:3001), not the ALB. The ALB's own
    # /ace/* route (below) stays up alongside this for now -- see the Origin
    # HTTPS rollout's step 3 comment further down. ace-client.service.ts
    # degrades gracefully (returns null, never throws) if this is ever
    # unset or unreachable. Takes effect when web and worker next deploy
    # (their services ignore task_definition changes; the deploy workflows
    # start from the latest revision).
    { name = "ACE_SERVICE_URL", value = local.ace_service_url },
    # Phase 9 -- the frontend's custom domain, plus its raw CloudFront
    # domain kept alongside it during cutover (CloudFront keeps serving the
    # default *.cloudfront.net hostname even once an alias is attached, so
    # anything still pointed at it -- a stale bookmark, an uninvalidated
    # cache -- doesn't start failing CORS the moment the alias goes live).
    # Express's CORS middleware (src/index.ts, src/config/index.ts's
    # corsOrigins) rejects any origin not in this list; without it,
    # config/index.ts's fallback default (localhost only) silently blocks
    # every real browser request.
    { name = "CORS_ORIGINS", value = "https://ninja.s4carlisle.com,https://${module.frontend.cloudfront_domain_name}" },
  ]

  app_secrets = [
    { name = "DB_PASSWORD", valueFrom = "${module.database.master_user_secret_arn}:password::" },
    { name = "REDIS_AUTH_TOKEN", valueFrom = aws_secretsmanager_secret.redis_auth_token.arn },
    { name = "JWT_SECRET", valueFrom = aws_secretsmanager_secret.jwt_secret.arn },
    { name = "JWT_REFRESH_SECRET", valueFrom = aws_secretsmanager_secret.jwt_refresh_secret.arn },
    { name = "DOWNLOAD_TOKEN_SECRET", valueFrom = aws_secretsmanager_secret.download_token_secret.arn },
    { name = "ANTHROPIC_API_KEY", valueFrom = data.aws_secretsmanager_secret.anthropic.arn },
    { name = "GEMINI_API_KEY", valueFrom = data.aws_secretsmanager_secret.gemini.arn },
  ]
}

module "ecs_web" {
  source = "../../modules/ecs-service"

  environment        = "production"
  service_role       = "web"
  cluster_id         = aws_ecs_cluster.this.id
  cluster_name       = aws_ecs_cluster.this.name
  execution_role_arn = module.iam.execution_role_arn
  task_role_arn      = module.iam.task_role_arn
  private_subnet_ids = module.networking.private_subnet_ids
  security_group_id  = module.networking.ecs_security_group_id
  cpu                = 1024
  memory             = 2048
  desired_count      = 1
  s3_bucket_name     = module.storage.bucket_name
  command            = local.app_command
  extra_environment  = local.app_plain_environment
  secrets            = local.app_secrets
  attach_to_alb      = true
  target_group_arn   = module.alb.web_target_group_arn
}

module "ecs_worker" {
  source = "../../modules/ecs-service"

  environment        = "production"
  service_role       = "worker"
  cluster_id         = aws_ecs_cluster.this.id
  cluster_name       = aws_ecs_cluster.this.name
  execution_role_arn = module.iam.execution_role_arn
  task_role_arn      = module.iam.task_role_arn
  private_subnet_ids = module.networking.private_subnet_ids
  security_group_id  = module.networking.ecs_security_group_id
  # Mirrors staging's real ninja-backend-worker-task-definition.json
  # (cpu/memory) -- PDF/EPUB processing is heavier than the web service's
  # own request handling. Raised from 2048/8192 on 2026-10-18 to match
  # staging's own post-incident bump (see pdf-batch.config.ts's header
  # comment and this same file's ninja-backend-worker-task-definition.json
  # for the OOM incident this responds to) -- production hasn't run real
  # batch traffic yet, but there's no reason to deploy it under the exact
  # configuration that just OOM-killed staging twice.
  cpu    = 4096
  memory = 16384
  # Task count: var.worker_desired_count, 1 until go-live (matches the live
  # service), 2 at go-live in its own PR + apply. Why 2 at go-live: it was
  # raised from 1 on 2026-10-19 to match staging's own scale-out, for the
  # same reasoning as the cpu/memory bump's own comment above: the
  # concurrency budget (PdfConcurrencyBudget, see pdf-batch.config.ts) is
  # scoped per-TENANT, not per-container, so a single worker task was a hard
  # ceiling on how many different tenants' batches could ever process truly
  # concurrently, regardless of how much budget any one tenant had free.
  # Deliberately NOT paired with a defaultBudgetUnits increase -- that would
  # let two "large" (weight = defaultBudgetUnits, by design) items land on
  # the SAME single container simultaneously, reintroducing the exact OOM
  # this file's own memory bump was a response to. This only adds a second
  # container for BullMQ to distribute work across; one tenant's own large
  # items still serialize against each other exactly as before.
  desired_count  = var.worker_desired_count
  s3_bucket_name = module.storage.bucket_name
  command        = local.app_command
  # NODE_OPTIONS max-old-space-size matches the worker's own memory bump
  # above (leaving ~2GB of the 16GB task limit for non-V8 memory -- Buffers,
  # native library allocations -- the same margin staging's task definition
  # uses) -- worker-only, so it's concat'd onto the shared plain-env list
  # here rather than added to local.app_plain_environment, which the web
  # service (module.ecs_web above) also uses and has no need for this.
  #
  # WEIGHTS_SSM_PARAM / YOLO_SERVICE_URL (Phase 8, zone-detector-service.tf):
  # these two only change what zone-detection-cache.service.ts reads once
  # this new task-definition revision is actually deployed, which does NOT
  # happen on `terraform apply` -- module "ecs_worker"'s own aws_ecs_service
  # (see the ecs-service module) has lifecycle.ignore_changes = [
  # task_definition], deliberately, so Terraform registering a new revision
  # here never redeploys the live worker out from under the manual
  # deploy-backend-worker-production.yml pipeline. The running worker keeps
  # whatever revision that workflow last deployed (still Oct 13's) until the
  # next `workflow_dispatch` run -- its own describe-task-definition step
  # picks up this revision (and its image swap) together, same apply as
  # everywhere else in this file. Applying this PR alone is inert for the
  # worker; it only takes effect on the next real deploy (2 January).
  extra_environment = concat(local.app_plain_environment, [
    { name = "NODE_OPTIONS", value = "--max-old-space-size=14336" },
    { name = "WEIGHTS_SSM_PARAM", value = "/ninja/production/zone-extractor/model-weights-path" },
    { name = "YOLO_SERVICE_URL", value = "http://${local.zone_detector_dns_name}:8083" },
    { name = "YOLO_WARM_START_HOUR_IST", value = "9" },
    { name = "YOLO_WARM_END_HOUR_IST", value = "19" },
    # yolo-service-scaler.ts defaults to staging's own cluster/service
    # names (ninja-cluster / ninja-zone-detector-service) when these are
    # unset -- without them, the worker's on-demand scale-up/down would
    # target the wrong cluster entirely (or just AccessDenied, since the
    # task role's new grant below is scoped to production's real ARNs,
    # not staging's).
    { name = "YOLO_ECS_CLUSTER", value = aws_ecs_cluster.this.name },
    { name = "YOLO_ECS_SERVICE", value = local.zone_detector_ecs_service_name },
  ])
  secrets = local.app_secrets
}

# --- Phase 6: CloudFront ---
module "cloudfront" {
  source = "../../modules/cloudfront"

  environment  = "production"
  alb_dns_name = module.alb.alb_dns_name

  origin_protocol_policy = local.api_origin_https_only ? "https-only" : "http-only"
  origin_domain_name     = local.api_origin_hostname
}

# --- Phase 9: frontend static hosting (S3 + CloudFront) ---
# Separate distribution from the API's own CloudFront above -- mirrors
# staging's own real topology (two distinct CloudFront domains: frontend and
# backend), not a combined one. bucket_name reuses the exact name
# ninja-frontend's existing (previously never-applied) deploy-frontend-
# production.yml already hardcodes.

# Hardcoded rather than looked up via data "aws_acm_certificate" -- that
# data source was tried first, and the domain lookup itself worked (it
# resolved to this exact ARN), but the data source also eagerly calls
# acm:GetCertificate to populate attributes this module never reads, and
# the avrvenkatesa IAM identity used to apply this stack isn't granted that
# action (confirmed by a real `terraform plan` AccessDeniedException, not a
# guess). Hardcoding is safe here: this cert was requested and DNS-validated
# by hand in ACM before this block existed, and ACM keeps a certificate's
# ARN stable across its DNS-validated auto-renewals, so this won't need to
# change on renewal -- only if the certificate is ever deleted and
# re-requested from scratch.
locals {
  frontend_acm_certificate_arn = "arn:aws:acm:us-east-1:223643972423:certificate/152e148f-61bf-4524-abe4-3e08b879364c"
}

module "frontend" {
  source = "../../modules/static-site"

  environment         = "production"
  bucket_name         = "s4carlisle-ninja-frontend-prod"
  aliases             = ["ninja.s4carlisle.com"]
  acm_certificate_arn = local.frontend_acm_certificate_arn
}

# --- Phase 8: ACE microservice (EPUB accessibility checker) ---
#
# Small, separate service (own repo, own image -- C:\Users\avrve\projects\
# ace-microservice) -- not ninja-backend's own image, so it gets a
# dedicated security group and dedicated minimal IAM roles rather than
# sharing web/worker's (its ECR repo IS shared with staging -- see the data
# source below). ACE's own design has no database or
# secrets dependency at all ("No Secrets" per its staging deployment guide),
# so reusing the shared execution/task roles would hand it GetSecretValue
# on all 7 production secrets and S3 read/write/delete it never uses --
# these two roles grant neither.
#
# Routed off the SAME production ALB by path (/ace/*), not a new
# load balancer -- module.alb's http_listener_arn output exists specifically
# for this (see modules/alb/outputs.tf's own comment), mirroring staging's
# real ninja-alb-staging path-routing pattern exactly.
#
# ninja-backend calls this over plain HTTP (ACE_SERVICE_URL above), not
# HTTPS -- a deliberate continuation of Phase 4's own decision, not a new
# risk introduced here: the ALB has no HTTPS listener at all (CloudFront
# terminates the public HTTPS connection with its own certificate and talks
# to the ALB over plain HTTP internally -- modules/alb/main.tf's own
# comment). This /ace hop is the same VPC-internal, CloudFront-free trust
# boundary every other backend<->ALB call in this environment already uses.
#
# This internal call needs its own security-group rule to even reach the
# ALB at all -- see modules/networking/main.tf's new
# aws_security_group_rule.alb_ingress_from_ecs_tasks (the ALB's existing
# ingress rule only allows CloudFront's own edge network, which this call
# does not come from).

# Real AWS error on the actual apply: this repo already exists --
# ECR repositories are account+region scoped, not per-environment, same as
# ninja-backend's own ECR repo (confirmed in the Phase 0 audit: "ECR repos
# are NOT environment-specific... reuse as-is"). This is staging's own real
# ace-microservice repo; production reuses it rather than creating a
# duplicate, exactly like ninja-backend's shared image already does.
data "aws_ecr_repository" "ace" {
  name = "ace-microservice"
}

# web/worker reach Ace as ace.<namespace>:3001 inside the VPC, as staging
# does with ace.ninja.local -- production uses its own namespace rather than
# reusing staging's. Shares aws_service_discovery_private_dns_namespace.internal
# (zone-detector-service.tf) rather than declaring a second namespace: one
# Cloud Map namespace per VPC is enough, and zone-detector-service.tf's own
# comment on that resource explains the shared rationale.
locals {
  ace_service_url = "http://ace.${local.zone_detector_namespace_name}:3001"
}

resource "aws_service_discovery_service" "ace" {
  name = "ace"

  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.internal.id
    routing_policy = "MULTIVALUE"

    dns_records {
      ttl  = 10
      type = "A"
    }
  }

  # failure_threshold must be set explicitly -- an empty block is never sent
  # to AWS (provider 5.100), which makes every plan want to replace this
  # service. AWS always defaults to 1; staging's own ace service shows 1.
  health_check_custom_config {
    failure_threshold = 1
  }

  # Deregister any instances before deleting, so a replacement can't fail on
  # a registered instance.
  force_destroy = true
}

resource "aws_security_group" "ace_ecs" {
  name_prefix = "ninja-production-ace-sg-"
  description = "ACE microservice -- ingress from the production ALB only, on its own port."
  vpc_id      = module.networking.vpc_id

  lifecycle {
    create_before_destroy = true
  }

  ingress {
    description     = "HTTP from the production ALB only"
    from_port       = 3001
    to_port         = 3001
    protocol        = "tcp"
    security_groups = [module.networking.alb_security_group_id]
  }

  # Direct calls from web/worker by Cloud Map name (ACE_SERVICE_URL above).
  ingress {
    description     = "HTTP from the backend ECS tasks"
    from_port       = 3001
    to_port         = 3001
    protocol        = "tcp"
    security_groups = [module.networking.ecs_security_group_id]
  }

  egress {
    description = "All outbound (ECR pulls, CloudWatch Logs)"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name = "ninja-production-ace-sg"
  }
}

data "aws_iam_policy_document" "ace_ecs_tasks_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

# Standard ECR-pull + CloudWatch-Logs managed policy only -- no inline
# secrets policy at all (unlike modules/iam's ecs_task_execution), since
# ACE's task definition injects zero secrets.
resource "aws_iam_role" "ace_task_execution" {
  name               = "ninja-production-ace-task-execution-role"
  assume_role_policy = data.aws_iam_policy_document.ace_ecs_tasks_trust.json
}

resource "aws_iam_role_policy_attachment" "ace_task_execution_managed" {
  role       = aws_iam_role.ace_task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# Zero inline policies -- ACE's own running code makes no AWS API calls at
# all (confirmed: no S3/Secrets Manager dependency anywhere in its source).
resource "aws_iam_role" "ace_task" {
  name               = "ninja-production-ace-task-role"
  assume_role_policy = data.aws_iam_policy_document.ace_ecs_tasks_trust.json
}

resource "aws_lb_target_group" "ace" {
  name        = "ninja-production-ace-tg"
  port        = 3001
  protocol    = "HTTP"
  vpc_id      = module.networking.vpc_id
  target_type = "ip"

  health_check {
    path                = "/health"
    protocol            = "HTTP"
    matcher             = "200"
    interval            = 30
    timeout             = 10
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = {
    Name = "ninja-production-ace-tg"
  }
}

resource "aws_lb_listener_rule" "ace" {
  listener_arn = module.alb.http_listener_arn
  priority     = 10 # Matches staging's own ninja-alb-staging rule priority for /ace/*.

  condition {
    path_pattern {
      values = ["/ace/*"]
    }
  }

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.ace.arn
  }
}

module "ecs_ace" {
  source = "../../modules/ecs-service"

  environment        = "production"
  service_role       = "ace"
  container_name     = "ace-microservice"
  cluster_id         = aws_ecs_cluster.this.id
  cluster_name       = aws_ecs_cluster.this.name
  execution_role_arn = aws_iam_role.ace_task_execution.arn
  task_role_arn      = aws_iam_role.ace_task.arn
  private_subnet_ids = module.networking.private_subnet_ids
  security_group_id  = aws_security_group.ace_ecs.id
  # 1 vCPU / 4 GB, as staging's ace-microservice-task. A 55 MB EPUB peaked
  # at about 2.4 GB on staging. Takes effect at the next Ace deploy (the
  # deploy workflow starts from the latest task definition revision).
  cpu           = 1024
  memory        = 4096
  desired_count = 1
  image         = "${data.aws_ecr_repository.ace.repository_url}:latest"
  app_port      = 3001
  # ACE's own image runs via its own CMD (a start.sh that launches Xvfb then
  # node dist/index.js) -- no DB/Redis composition needed, unlike web/worker.
  command           = null
  extra_environment = []
  secrets           = []
  # Required argument, no default -- becomes an unused S3_BUCKET env var
  # ACE's own code never reads (its task role has no S3 grant at all, so
  # this value conveys no actual access).
  s3_bucket_name   = module.storage.bucket_name
  attach_to_alb    = true
  target_group_arn = aws_lb_target_group.ace.arn

  register_in_service_discovery = true
  service_registry_arn          = aws_service_discovery_service.ace.arn
}

# --- Origin HTTPS rollout (CloudFront -> ALB over TLS) ---
# One step per PR + apply; each is rolled back by reverting it. Order is
# enforced by preconditions (here and in the alb/cloudfront modules).
#   Step 1: api_origin_https_listener = true + api_origin_hostname -> 443
#           listener + 443 ingress group. No traffic moves. The listener's
#           certificate ARN (ISSUED, ap-south-1) is read from the SSM
#           parameter below, so no account-specific ARN is committed; create
#           it before applying step 1:
#             aws ssm put-parameter --region ap-south-1 --type String \
#               --name /ninja/production/api-origin/certificate-arn \
#               --value <certificate ARN>
#   Step 2: api_origin_https_only = true -> CloudFront uses the hostname over
#           https-only (Host header no longer forwarded).
#   Step 3: alb_http_default_deny = true -> port 80 answers 403 except /ace/*
#           (ALB route to Ace, kept alongside Cloud Map for now -- see
#           ACE_SERVICE_URL's own comment above).
locals {
  api_origin_https_listener = true
  api_origin_hostname       = "api-origin.ninja.s4carlisle.com"
  api_origin_https_only     = false
  alb_http_default_deny     = false
}

data "aws_ssm_parameter" "api_origin_certificate_arn" {
  count = local.api_origin_https_listener ? 1 : 0
  name  = "/ninja/production/api-origin/certificate-arn"
}

output "api_origin_rollout" {
  value = {
    https_listener = module.alb.https_listener_arn != null
    https_only     = local.api_origin_https_only
    http_deny      = local.alb_http_default_deny
  }

  precondition {
    condition     = local.api_origin_https_listener == (local.api_origin_hostname != null)
    error_message = "Step 1 sets api_origin_https_listener and api_origin_hostname together."
  }
  precondition {
    condition     = !local.api_origin_https_listener || can(regex("^arn:aws:acm:ap-south-1:[0-9]{12}:certificate/[0-9a-f-]+$", data.aws_ssm_parameter.api_origin_certificate_arn[0].value))
    error_message = "SSM /ninja/production/api-origin/certificate-arn must hold an ACM certificate ARN in ap-south-1."
  }
  precondition {
    condition     = !local.api_origin_https_only || local.api_origin_https_listener
    error_message = "Step 2 (https-only) needs step 1 (certificate + 443 listener)."
  }
  precondition {
    condition     = !local.alb_http_default_deny || local.api_origin_https_only
    error_message = "Step 3 (port 80 deny) needs step 2: CloudFront must already use HTTPS."
  }
}

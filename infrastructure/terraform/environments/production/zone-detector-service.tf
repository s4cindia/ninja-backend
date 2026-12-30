# Phase 8 PR 3 of 3: the zone-detector ECS service itself, service
# discovery, and health check. On-demand scaling (not a Terraform-level
# schedule -- see the on-demand comment further down) rides on PR 2's
# capacity provider (aws_ecs_capacity_provider.zone_detector_gpu)
# and PR 1's IAM grant (module.iam.task_role_arn already has
# ssm:GetParameter + s3:GetObject for the weights). Reuses that same task
# role and the execution role (module.iam.execution_role_arn) rather than
# creating dedicated ones -- the two Phase 8 statements on the task role
# were written for exactly this read, and this task needs nothing else
# (no DB/Redis secrets, no app S3 writes).

locals {
  zone_detector_namespace_name = "ninja-production.local"
  zone_detector_service_name   = "zone-detector"
  zone_detector_dns_name       = "${local.zone_detector_service_name}.${local.zone_detector_namespace_name}"

  # Mutable :production tag, no ignore_changes (see the service's own
  # comment on why) -- but Terraform only notices a NEW image behind the
  # same tag if something else tells it to. A plain `terraform apply`
  # with no other diff will NOT roll out a freshly-pushed :production
  # image. Force it explicitly:
  #   aws ecs update-service --cluster ninja-production-cluster \
  #     --service ninja-production-zone-detector-service \
  #     --force-new-deployment
  zone_detector_ecr_image = "${var.aws_account_id}.dkr.ecr.${var.aws_region}.amazonaws.com/ninja-zone-detector:production"
}

resource "aws_cloudwatch_log_group" "zone_detector" {
  name              = "/ecs/ninja-production-zone-detector"
  retention_in_days = 30
}

# Private DNS namespace for in-VPC service-to-service calls -- mirrors
# staging's own ninja-zone-detector.ninja.local, but production's own
# namespace in production's own VPC (staging's doesn't exist here). Shared
# with ACE (main.tf's aws_service_discovery_service.ace): the zone detector
# is purely an internal worker dependency with no reason to ever go through
# the internet-facing ALB, and ACE reaches web/worker over Cloud Map too
# (main.tf's ACE_SERVICE_URL) rather than a second namespace per service.
resource "aws_service_discovery_private_dns_namespace" "internal" {
  name        = local.zone_detector_namespace_name
  description = "Ninja production internal service discovery"
  vpc         = module.networking.vpc_id
  tags        = {}
}

resource "aws_service_discovery_service" "zone_detector" {
  name = local.zone_detector_service_name

  dns_config {
    namespace_id = aws_service_discovery_private_dns_namespace.internal.id

    dns_records {
      ttl  = 10
      type = "A"
    }

    routing_policy = "MULTIVALUE"
  }

  # Real Route 53 health checks can't reach private, non-routable task
  # IPs -- ECS's own container health check (below) is what actually
  # drives this record's health instead.
  health_check_custom_config {
    failure_threshold = 1
  }
}

# Worker (module.ecs_worker above) and the one-off smoke-test task
# (aws_ecs_task_definition.zone_detector_smoke_test below) both live in
# this same security group, but its only existing ingress rule is "from
# the ALB, on var.app_port" -- nothing lets one task in this group reach
# another task in this same group on any port. Without this rule, every
# other piece here (capacity, service, Cloud Map DNS) would look healthy
# while the worker's actual calls to it silently timed out.
#
# Intentionally opens 8083 to every task in this security group (web,
# worker, ace, the smoke-test runner), not just the worker -- this SG
# has no finer-grained way to say "only the worker" short of a second,
# dedicated security group per service, which doesn't exist today for
# any of the other services either. Accepted as consistent with the
# existing single-shared-SG design, not an oversight.
resource "aws_security_group_rule" "ecs_tasks_ingress_zone_detector" {
  type                     = "ingress"
  from_port                = 8083
  to_port                  = 8083
  protocol                 = "tcp"
  security_group_id        = module.networking.ecs_security_group_id
  source_security_group_id = module.networking.ecs_security_group_id
  description              = "Zone detector (8083) from other ECS tasks (worker, smoke-test runner)"
}

resource "aws_ecs_task_definition" "zone_detector" {
  family                   = "ninja-production-zone-detector-task"
  requires_compatibilities = ["EC2"]
  network_mode             = "awsvpc"
  cpu                      = tostring(var.zone_detector_task_cpu)
  memory                   = tostring(var.zone_detector_task_memory)
  execution_role_arn       = module.iam.execution_role_arn
  task_role_arn            = module.iam.task_role_arn

  container_definitions = jsonencode([
    {
      name      = "ninja-zone-detector"
      image     = local.zone_detector_ecr_image
      essential = true

      portMappings = [
        { containerPort = 8083, protocol = "tcp" }
      ]

      resourceRequirements = [
        { type = "GPU", value = "1" }
      ]

      # Same values as zone-detection-cache.service.ts's own defaults, set
      # explicitly rather than left to each side's own fallback so both
      # halves of this integration can never silently drift apart.
      environment = concat(
        [
          { name = "RENDER_DPI", value = "150" },
          { name = "MAX_EDGE", value = "1280" },
          { name = "IMGSZ", value = "1024" },
          { name = "CONF", value = "0.25" },
          { name = "WEIGHTS_SSM_PARAM", value = local.zone_detector_weights_ssm_param_path },
          { name = "AWS_REGION", value = var.aws_region },
        ],
        # Optional, unset by default -- see zone_detector_weights_s3_uri's
        # own description for why this is additive, not a replacement.
        var.zone_detector_weights_s3_uri == null ? [] : [
          { name = "MODEL_WEIGHTS_S3", value = var.zone_detector_weights_s3_uri }
        ]
      )

      healthCheck = {
        command     = ["CMD-SHELL", "curl -f http://localhost:8083/health || exit 1"]
        interval    = 30
        timeout     = 10
        retries     = 5
        startPeriod = 120
      }

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.zone_detector.name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "ecs"
        }
      }
    }
  ])
}

resource "aws_ecs_service" "zone_detector" {
  # Kept in sync with main.tf's own local of the same literal
  # (zone_detector_ecs_service_name), which module "iam" and the
  # worker's YOLO_ECS_SERVICE env var both also reference -- see that
  # local's own comment for why it can't just read this resource's name
  # back (dependency cycle through module.iam).
  name            = local.zone_detector_ecs_service_name
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.zone_detector.arn
  desired_count   = var.zone_detector_desired_count

  # Defaults (100/200) would start a second task, requesting a second
  # GPU=1 slot, before stopping the first on every task-definition
  # change -- the ASG normally holds exactly one g4dn.xlarge, so the new
  # task would sit PENDING until the capacity provider scaled out (or
  # forever, outside the scale-up window). Accept brief downtime on
  # deploys instead: stop the old task before starting the new one.
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  # Deliberately NO lifecycle.ignore_changes = [task_definition] here,
  # unlike module "ecs_web"/"ecs_worker" (see the ecs-service module's own
  # comment on why they need it). Those exist because a separate,
  # out-of-band GitHub Actions pipeline owns their image/rollout -- there
  # is no equivalent pipeline for this service (no deploy workflow exists
  # for zone-detector-service/ at all). Terraform is the ONLY thing that
  # manages this task definition, so it SHOULD roll out a new revision
  # immediately on apply -- that's how this service "starts on its own"
  # the moment this PR is applied, rather than sitting registered but
  # undeployed the way the worker's new env vars do above.
  capacity_provider_strategy {
    capacity_provider = aws_ecs_capacity_provider.zone_detector_gpu.name
    weight            = 1
    base              = 0
  }

  network_configuration {
    subnets         = module.networking.private_subnet_ids
    security_groups = [module.networking.ecs_security_group_id]
  }

  service_registries {
    registry_arn = aws_service_discovery_service.zone_detector.arn
  }

  # The worker's own on-demand scaler (yolo-service-scaler.ts,
  # ensureYoloServiceUp/scaleYoloServiceDown) owns desired_count now,
  # calling ecs:UpdateService directly -- no Application Auto Scaling
  # target or scheduled action exists for this service (removed; see
  # below). Without this ignore_changes, a later `apply` would see the
  # scaler's own change as drift and reset desired_count back to
  # var.zone_detector_desired_count, fighting the scaler.
  lifecycle {
    ignore_changes = [desired_count]
  }
}

# On-demand, not scheduled: yolo-service-scaler.ts (the worker's own
# task role, granted in module "iam") calls ecs:UpdateService directly
# to scale this service to 1 before a detection and back to 0 once
# idle, with its own business-hours warm-window suppression
# (YOLO_WARM_START_HOUR_IST=9 / YOLO_WARM_END_HOUR_IST=19, weekday-aware
# -- see isWithinWarmWindow()) that keeps it warm 9am-7pm IST without a
# Terraform-level schedule duplicating that same window one layer down.
# This PR removed the aws_autoscaling_schedule / aws_appautoscaling_*
# resources that used to drive this on a fixed UTC cron: they were a
# second, independent scheduler for the exact same window the app
# already owns, and (unlike isWithinWarmWindow()) weren't even
# weekday-aware. The GPU capacity provider's managed scaling
# (zone-detector-capacity.tf, target_capacity = 100, status = ENABLED)
# reacts to the scaler's desired_count changes on its own -- when
# desired_count rises above 0 with no capacity, it drives the ASG's own
# desired_capacity up (the ASG's min_size stays 0; see that resource's
# own comment), the same multi-minute cold start
# yolo-service-scaler.ts's 10-minute poll + one retry already budgets
# for. There's just no scheduled pre-warm anymore, so the first request
# after an idle period always pays that cold start.

# Standalone smoke test (31 December), no app involvement: the zone
# detector has no public ingress, so this is a one-off FARGATE task in the
# same VPC, reusing the already-proven-reachable ninja-backend image
# (it already has curl) rather than pulling an untested public image
# through a NAT path that may not even be needed for ECR.
#
# zone_detector_desired_count defaults to 0 now (no scheduled scale-up
# exists anymore -- see that variable's own comment), so the actual
# zone-detector service isn't running at all until scaled up by hand.
# This smoke test calls it over its service-discovery DNS name, so the
# service itself -- not just this one-off task -- has to be up first:
#   aws ecs update-service --cluster ninja-production-cluster \
#     --service ninja-production-zone-detector-service --desired-count 1
#   aws ecs wait services-stable --cluster ninja-production-cluster \
#     --services ninja-production-zone-detector-service
#
# Then run the smoke test task itself:
#   aws ecs run-task --cluster ninja-production-cluster \
#     --task-definition ninja-production-zone-detector-smoke-test \
#     --launch-type FARGATE \
#     --network-configuration "awsvpcConfiguration={subnets=[subnet-0a211ad7462608f13,subnet-0743f4669db33f5ef],securityGroups=[sg-0ecb1221f8b746489],assignPublicIp=DISABLED}"
# Then: aws ecs wait tasks-stopped ...; check the exit code and
# /ecs/ninja-production-zone-detector-smoke-test log group the same way
# the migration task below does. Checks /health reports status "healthy"
# AND a non-empty model name (confirming the weights actually loaded, not
# just that the HTTP server is up) -- a real /detect-with-one-page check
# needs a real rendered page image, which is app test data, not
# something this Terraform-only PR fabricates; do that by hand once this
# passes, with a real fixture.
#
# Scale back down once done -- nothing else will, with no schedule and no
# real detection job to trigger the worker's own idle scale-down:
#   aws ecs update-service --cluster ninja-production-cluster \
#     --service ninja-production-zone-detector-service --desired-count 0
resource "aws_ecs_task_definition" "zone_detector_smoke_test" {
  family                   = "ninja-production-zone-detector-smoke-test"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "512"
  execution_role_arn       = module.iam.execution_role_arn

  container_definitions = jsonencode([
    {
      name      = "smoke-test"
      image     = "${var.aws_account_id}.dkr.ecr.${var.aws_region}.amazonaws.com/ninja-backend:production"
      essential = true
      # Tolerant of either compact or spaced JSON (FastAPI's default
      # json.dumps emits "status": "healthy" with a space after the
      # colon) -- a strict no-space match would fail against a
      # genuinely healthy response.
      command = [
        "sh", "-c",
        "set -e; echo Checking $ZONE_DETECTOR_URL/health...; RESP=$(curl -fsS \"$ZONE_DETECTOR_URL/health\"); echo \"$RESP\"; echo \"$RESP\" | grep -qE '\"status\"[[:space:]]*:[[:space:]]*\"healthy\"' || (echo 'not healthy' && exit 1); echo \"$RESP\" | grep -qE '\"model\"[[:space:]]*:[[:space:]]*\"[^\"]+\"' || (echo 'no model loaded' && exit 1); echo OK"
      ]
      environment = [
        { name = "ZONE_DETECTOR_URL", value = "http://${local.zone_detector_dns_name}:8083" }
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = "/ecs/ninja-production-zone-detector-smoke-test"
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "ecs"
        }
      }
    }
  ])
}

resource "aws_cloudwatch_log_group" "zone_detector_smoke_test" {
  name              = "/ecs/ninja-production-zone-detector-smoke-test"
  retention_in_days = 7
}

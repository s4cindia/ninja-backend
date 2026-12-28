# Phase 8 PR 3 of 3: the zone-detector ECS service itself, service
# discovery, health check, and the S4-working-hours scale schedule. Rides
# on PR 2's capacity provider (aws_ecs_capacity_provider.zone_detector_gpu)
# and PR 1's IAM grant (module.iam.task_role_arn already has
# ssm:GetParameter + s3:GetObject for the weights). Reuses that same task
# role and the execution role (module.iam.execution_role_arn) rather than
# creating dedicated ones -- the two Phase 8 statements on the task role
# were written for exactly this read, and this task needs nothing else
# (no DB/Redis secrets, no app S3 writes).

locals {
  zone_detector_namespace_name = "ninja.production.local"
  zone_detector_service_name   = "zone-detector"
  zone_detector_dns_name       = "${local.zone_detector_service_name}.${local.zone_detector_namespace_name}"

  # Same value as environments/production/main.tf's own
  # zone_detector_weights_ssm_param_path local (PR 1, a separate branch
  # this one isn't stacked on) -- duplicated here for now rather than
  # referenced, since that local doesn't exist in this branch's tree yet.
  # Dedupe to a single reference once PR 1 merges and this branch is
  # rebased onto updated main.
  zone_detector_weights_ssm_param_path = "/ninja/production/zone-extractor/model-weights-path"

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

# Private DNS namespace for in-VPC service-to-service calls only -- mirrors
# staging's own ninja-zone-detector.ninja.local, but production's own
# namespace in production's own VPC (staging's doesn't exist here). ACE
# uses ALB path-routing instead (module.alb.alb_dns_name/ace) because it's
# effectively a peer of the main app; the zone detector is purely an
# internal worker dependency with no reason to ever go through the
# internet-facing ALB, so Cloud Map is the better fit here, same as
# staging's own choice.
resource "aws_service_discovery_private_dns_namespace" "internal" {
  name = local.zone_detector_namespace_name
  vpc  = module.networking.vpc_id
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
  name            = "ninja-production-zone-detector-service"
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

  # Application Auto Scaling (below) owns desired_count after the first
  # apply. Without this, any later apply outside the S4 working-hours
  # window would reset it to var.zone_detector_desired_count (1) while
  # the ASG sits at 0 capacity -- a permanently PENDING task with
  # nowhere to place it. task_definition is NOT in this list; Terraform
  # still manages that, per the comment above.
  lifecycle {
    ignore_changes = [desired_count]
  }
}

# S4 working hours, matching staging's own YOLO_WARM_START_HOUR_IST=9 /
# YOLO_WARM_END_HOUR_IST=19 (now also set on the worker above) --
# 09:00-19:00 IST == 03:30-13:30 UTC (IST has no DST). Two layers, both
# needed: the ASG schedule brings up/tears down the EC2 host itself
# (capacity); the service schedule brings the ECS service's own
# desired_count to match, so there isn't a permanently-PENDING task
# outside these hours when desired_count would otherwise stay at 1 with
# nowhere to place it.
#
# Deliberately staggered, not both firing at :30 on the dot:
#   - Scale-up: the ASG starts booting at 03:15, 15 minutes before the
#     service asks for a task at 03:30. An EC2 host needs real time to
#     launch and register with ECS before it can accept a placement, and
#     the container's own startPeriod (120s) only covers the container,
#     not the host -- without this lead time the detector isn't actually
#     healthy by 09:00 IST, which is exactly when the worker's
#     YOLO_WARM_START_HOUR_IST=9 starts expecting it.
#   - Scale-down: the service stops asking for a task at 13:25, 5 minutes
#     before the ASG terminates the host at 13:30, so the task drains on
#     its own schedule rather than being cut out from under itself by an
#     instance termination racing its own shutdown.
resource "aws_autoscaling_schedule" "zone_detector_scale_up" {
  scheduled_action_name  = "zone-detector-scale-up"
  autoscaling_group_name = aws_autoscaling_group.zone_detector_gpu.name
  recurrence             = "15 3 * * *"
  min_size               = 1
  max_size               = 2
  desired_capacity       = 1
}

resource "aws_autoscaling_schedule" "zone_detector_scale_down" {
  scheduled_action_name  = "zone-detector-scale-down"
  autoscaling_group_name = aws_autoscaling_group.zone_detector_gpu.name
  recurrence             = "30 13 * * *"
  min_size               = 0
  max_size               = 2
  desired_capacity       = 0
}

resource "aws_appautoscaling_target" "zone_detector" {
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.this.name}/${aws_ecs_service.zone_detector.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = 0
  # Matches the ASG's own max_size (2) above, not just its current
  # desired_count of 1 -- so a future second GPU host doesn't also need
  # a Terraform change here just to be usable by this service.
  max_capacity = 2
}

resource "aws_appautoscaling_scheduled_action" "zone_detector_scale_up" {
  name               = "zone-detector-scale-up"
  service_namespace  = aws_appautoscaling_target.zone_detector.service_namespace
  resource_id        = aws_appautoscaling_target.zone_detector.resource_id
  scalable_dimension = aws_appautoscaling_target.zone_detector.scalable_dimension
  schedule           = "cron(30 3 * * ? *)"

  scalable_target_action {
    min_capacity = 1
    max_capacity = 1
  }
}

resource "aws_appautoscaling_scheduled_action" "zone_detector_scale_down" {
  name               = "zone-detector-scale-down"
  service_namespace  = aws_appautoscaling_target.zone_detector.service_namespace
  resource_id        = aws_appautoscaling_target.zone_detector.resource_id
  scalable_dimension = aws_appautoscaling_target.zone_detector.scalable_dimension
  schedule           = "cron(25 13 * * ? *)"

  scalable_target_action {
    min_capacity = 0
    max_capacity = 0
  }
}

# Standalone smoke test (31 December), no app involvement: the zone
# detector has no public ingress, so this is a one-off FARGATE task in the
# same VPC, reusing the already-proven-reachable ninja-backend image
# (it already has curl) rather than pulling an untested public image
# through a NAT path that may not even be needed for ECR. Run with:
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

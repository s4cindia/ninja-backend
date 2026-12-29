# Two roles, same split staging already uses (per ninja-backend-worker-task-
# definition.json's real executionRoleArn/taskRoleArn): the EXECUTION role is
# what ECS itself assumes to pull the image and inject secrets before the
# container starts; the TASK role is what the running application code
# assumes for its own AWS SDK calls (S3). Deliberately separate, dedicated
# production roles rather than reusing staging's -- consistent with every
# other Phase 2/3 resource being a clean, isolated production copy rather
# than a shared one.

data "aws_iam_policy_document" "ecs_tasks_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ecs_task_execution" {
  name               = "ninja-${var.environment}-ecs-task-execution-role"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

resource "aws_iam_role_policy_attachment" "ecs_task_execution_managed" {
  role       = aws_iam_role.ecs_task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# The managed policy above covers ECR pull + awslogs -- it does NOT cover
# reading the specific Secrets Manager secrets the task definition injects
# (ninja/production/*, the RDS-managed secret, staging's shared
# anthropic/gemini secrets), so that's a separate, narrowly-scoped inline
# policy rather than a broader SecretsManagerReadWrite-style grant.
data "aws_iam_policy_document" "ecs_task_execution_secrets" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = var.secret_arns
  }
}

resource "aws_iam_role_policy" "ecs_task_execution_secrets" {
  name   = "secrets-access"
  role   = aws_iam_role.ecs_task_execution.id
  policy = data.aws_iam_policy_document.ecs_task_execution_secrets.json
}

resource "aws_iam_role" "ecs_task" {
  name               = "ninja-${var.environment}-ecs-task-role"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

# Scoped to exactly the production file-storage bucket -- not S3FullAccess.
data "aws_iam_policy_document" "ecs_task_s3" {
  statement {
    actions   = ["s3:ListBucket"]
    resources = [var.s3_bucket_arn]
  }
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${var.s3_bucket_arn}/*"]
  }
}

resource "aws_iam_role_policy" "ecs_task_s3" {
  name   = "s3-access"
  role   = aws_iam_role.ecs_task.id
  policy = data.aws_iam_policy_document.ecs_task_s3.json
}

# Zone Detection Cache (Phase 8) -- zone-detection-cache.service.ts reads the
# detector's weights-location pointer from SSM and its cached object from S3.
# Scoped to this environment's own SSM path (not staging's) -- staging hand-
# applies its own copy of this same SSM grant to its own, differently-named,
# non-Terraform-managed role (see
# infrastructure/iam/ninja-backend-task-role-zone-detection-cache-policy.json
# and its README), so the two environments never share one SSM parameter.
# No S3 statement here: ecs_task_s3 above already grants s3:GetObject on
# this same ${var.s3_bucket_arn}/* for this role, so a second grant on the
# same resource would be redundant.
# Safe to land before the SSM parameter itself exists: a denied/missing read
# here is caught non-fatally (see that service and seam-c-tag.service.ts).
# No KMS statement: staging's own real policy (the JSON file referenced
# above) has none either for the same ssm:GetParameter action, confirming
# this parameter is a plain String, not a KMS-encrypted SecureString.
data "aws_iam_policy_document" "ecs_task_zone_detection_cache" {
  statement {
    actions   = ["ssm:GetParameter"]
    resources = [var.zone_detector_weights_ssm_param_arn]
  }
}

resource "aws_iam_role_policy" "ecs_task_zone_detection_cache" {
  name   = "zone-detection-cache-access"
  role   = aws_iam_role.ecs_task.id
  policy = data.aws_iam_policy_document.ecs_task_zone_detection_cache.json
}

# Zone Detector On-Demand Scaling (Phase 8) -- yolo-service-scaler.ts scales
# the zone-detector service up/down on demand, from the worker's own task
# role (ensureYoloServiceUp/scaleYoloServiceDown). Exactly the four ECS SDK
# calls that file makes, no more: UpdateService + DescribeServices scoped
# to that one service; ListTasks + DescribeTasks scoped to the cluster via
# the ecs:cluster condition key, since neither action supports a specific-
# task-ARN resource scope (task IDs aren't known ahead of a ListTasks
# call) -- the same condition-key pattern already used for
# ninja-production-deploy-policy's RunMigrationTask statement.
data "aws_iam_policy_document" "ecs_task_zone_detector_scaling" {
  statement {
    actions   = ["ecs:UpdateService", "ecs:DescribeServices"]
    resources = [var.zone_detector_service_arn]
  }
  statement {
    actions   = ["ecs:ListTasks", "ecs:DescribeTasks"]
    resources = ["*"]
    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [var.zone_detector_cluster_arn]
    }
  }
}

resource "aws_iam_role_policy" "ecs_task_zone_detector_scaling" {
  name   = "zone-detector-scaling"
  role   = aws_iam_role.ecs_task.id
  policy = data.aws_iam_policy_document.ecs_task_zone_detector_scaling.json
}

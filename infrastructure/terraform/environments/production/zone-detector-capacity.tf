# Phase 8: GPU capacity substrate for the zone-detector service (PR 2 of 3 --
# this PR only provisions the capacity provider; the ECS service/task
# definition that actually runs on it, service discovery, health check and
# the S4-working-hours scale schedule are a separate, later PR). Mirrors
# staging's own hand-applied setup (ninja-docling-gpu-asg /
# ninja-docling-gpu-lt / ninja-docling-gpu-cp, g4dn.xlarge, ecsInstanceRole),
# but Terraform-managed here, unlike staging (staging has zero Terraform
# involvement in its ECS infra -- see the ecs-service module's own
# ignore_changes comment).

# Resolved through AWS's own public SSM parameter rather than staging's
# fixed ami-0c329e08c521f8b07, so this never silently drifts onto a stale
# image as new GPU-optimized AMIs are released. Staging could follow later
# -- a separate, standalone PR, not part of this one.
data "aws_ssm_parameter" "ecs_gpu_ami" {
  name = "/aws/service/ecs/optimized-ami/amazon-linux-2/gpu/recommended/image_id"
}

# Generic, account-wide EC2-for-ECS role -- the same one staging's own GPU
# launch template already uses. Carries no application permissions (those
# live on the ECS task role, module.iam.task_role_arn, assumed by the
# container itself, not the host); its only job is letting the EC2 host
# register with ECS and pull images, identical for every GPU workload
# regardless of environment. No production-specific equivalent exists, and
# none is needed: a per-environment copy would differ from this one in name
# only.
data "aws_iam_instance_profile" "ecs_instance_role" {
  name = "ecsInstanceRole"
}

resource "aws_launch_template" "zone_detector_gpu" {
  name_prefix   = "ninja-production-zone-detector-gpu-"
  image_id      = data.aws_ssm_parameter.ecs_gpu_ami.value
  instance_type = var.zone_detector_instance_type

  iam_instance_profile {
    name = data.aws_iam_instance_profile.ecs_instance_role.name
  }

  # IMDSv2 only -- production hosts should not allow the unauthenticated
  # v1 metadata path. Hop limit 2 (not the default 1) so a container,
  # one network hop further from the host than the host itself, can still
  # reach the metadata service through the bridge/awsvpc network.
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  vpc_security_group_ids = [module.networking.ecs_security_group_id]

  # Standard ECS-optimized-AMI bootstrap: join this specific cluster, not
  # whatever "default" the AMI would otherwise register with. GPU support
  # must be enabled explicitly too (matches infrastructure/gpu/setup-gpu-
  # infrastructure.sh's own bootstrap) -- without it the ECS agent never
  # advertises a GPU resource at all, so the detector task's own
  # resourceRequirements: [{type = "GPU", value = "1"}] could never be
  # placed on this host.
  user_data = base64encode(<<-EOF
    #!/bin/bash
    echo "ECS_CLUSTER=${aws_ecs_cluster.this.name}" >> /etc/ecs/ecs.config
    echo "ECS_ENABLE_GPU_SUPPORT=true" >> /etc/ecs/ecs.config
  EOF
  )

  tag_specifications {
    resource_type = "instance"
    tags = {
      Name = "ninja-production-zone-detector-gpu"
    }
  }

  tags = {
    Name = "ninja-production-zone-detector-gpu-lt"
  }
}

# min 0 / max 2, mirroring staging's own ninja-docling-gpu-asg exactly.
# desired_capacity stays 0 here -- PR 3's scheduled actions (S4 working
# hours) are what actually bring an instance up. Applying this PR alone
# must not start incurring GPU cost on its own.
resource "aws_autoscaling_group" "zone_detector_gpu" {
  name                = "ninja-production-zone-detector-gpu-asg"
  min_size            = 0
  max_size            = 2
  desired_capacity    = 0
  vpc_zone_identifier = module.networking.private_subnet_ids

  launch_template {
    id      = aws_launch_template.zone_detector_gpu.id
    version = "$Latest"
  }

  # Required for an ECS capacity provider's managed_termination_protection:
  # ECS itself, not the ASG's own default scale-in policy, decides which
  # instance to drain and terminate, so a GPU task in flight is never cut
  # out from under itself by an unrelated scale-in choice.
  protect_from_scale_in = true

  tag {
    key                 = "Name"
    value               = "ninja-production-zone-detector-gpu"
    propagate_at_launch = true
  }

  # Managed scaling (above) has ECS itself drive desired_capacity once
  # this capacity provider is attached to a service -- without this, the
  # next apply would see that as drift and reset it to 0, fighting PR 3's
  # scheduled scale-up/down and potentially terminating an in-flight task.
  lifecycle {
    ignore_changes = [desired_capacity]
  }
}

resource "aws_ecs_capacity_provider" "zone_detector_gpu" {
  name = "ninja-production-zone-detector-gpu-cp"

  auto_scaling_group_provider {
    auto_scaling_group_arn         = aws_autoscaling_group.zone_detector_gpu.arn
    managed_termination_protection = "ENABLED"

    managed_scaling {
      status          = "ENABLED"
      target_capacity = 100
    }
  }
}

# First capacity-provider association for this cluster -- web/worker/ace all
# schedule via launch_type = "FARGATE" directly (see the ecs-service
# module), so this doesn't touch them.
resource "aws_ecs_cluster_capacity_providers" "this" {
  cluster_name       = aws_ecs_cluster.this.name
  capacity_providers = [aws_ecs_capacity_provider.zone_detector_gpu.name]
}

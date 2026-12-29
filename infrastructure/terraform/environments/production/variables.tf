variable "aws_region" {
  description = "AWS region for every production resource -- same region staging already runs in."
  type        = string
  default     = "ap-south-1"
}

variable "worker_desired_count" {
  description = "Production worker ECS service task count. 1 until go-live (matches the live service); 2 at go-live, in its own PR + apply. See the desired_count comment on module \"ecs_worker\" in main.tf for why 2."
  type        = number
  default     = 1

  validation {
    condition     = var.worker_desired_count >= 1 && var.worker_desired_count == floor(var.worker_desired_count)
    error_message = "worker_desired_count must be a whole number of at least 1."
  }
}

variable "zone_detector_instance_type" {
  description = "EC2 instance type for the Phase 8 zone-detector GPU capacity provider. Matches staging's own ninja-docling-gpu-lt launch template (g4dn.xlarge) -- single GPU, 4 vCPU / 16 GiB, the tight fit for the zone-detector task's own cpu=4096/memory=15360/GPU=1 shape."
  type        = string
  default     = "g4dn.xlarge"
}

variable "zone_detector_desired_count" {
  description = "Zone-detector ECS service task count. Starts at 0 -- there is no scheduled or automatic scale-up anymore (the S4-working-hours scheduled actions this used to reference were removed; the worker's own on-demand scaler, yolo-service-scaler.ts, owns desired_count from here via direct ecs:UpdateService calls, via lifecycle.ignore_changes on the service). The 31 December standalone smoke test scales this to 1 by hand first, then back to 0 afterwards -- see the smoke-test task definition's own comment for the exact commands."
  type        = number
  default     = 0
}

variable "zone_detector_task_cpu" {
  description = "Zone-detector task cpu units. Confirmed against staging's real ninja-zone-detector:3 task definition (describe-task-definition, 2026-12-29): the g4dn.xlarge host's full 4096 vCPU units -- not the conservative half-host default this carried before that confirmation."
  type        = number
  default     = 4096
}

variable "zone_detector_task_memory" {
  description = "Zone-detector task memory (MiB). Confirmed against staging's real ninja-zone-detector:3 task definition (describe-task-definition, 2026-12-29) -- see zone_detector_task_cpu."
  type        = number
  default     = 15360
}

variable "zone_detector_weights_s3_uri" {
  description = "Direct s3://bucket/key to the zone-detector's YOLO weights, passed to the detector as MODEL_WEIGHTS_S3, which the service's own code prefers over an SSM lookup (lower-latency, no cold-start SSM round-trip -- see zone-detector-service/main.py's own _resolve_weights_uri()). Production's private subnets do have NAT (unlike staging's GPU subnet), so WEIGHTS_SSM_PARAM alone would work too, but setting both matches staging's own pattern and doesn't depend on that NAT path at all. Set to the real promoted baseline-v7 weights object, 2026-12-29."
  type        = string
  default     = "s3://ninja-epub-production/ml/zone-detector/baseline-v7/best.pt"
}

variable "aws_account_id" {
  description = "AWS account ID hosting both staging and production (confirmed via Phase 0 audit, 2026-10-07)."
  type        = string
  default     = "223643972423"
}

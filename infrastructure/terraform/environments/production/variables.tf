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
  description = "Zone-detector ECS service task count. Starts at 1 (not 0) so applying this PR brings the service up on its own for the 31 December standalone smoke test, ahead of the 2 January app release. The S4-working-hours scheduled actions (zone-detector-service.tf) take over day-to-day afterwards."
  type        = number
  default     = 1
}

variable "zone_detector_task_cpu" {
  description = "Zone-detector task cpu units. NOT confirmed against staging's real ninja-zone-detector:3 task definition -- this is a conservative default (half of the g4dn.xlarge host's 4096 total, leaving headroom for the ECS agent and OS) pending that confirmation."
  type        = number
  default     = 2048
}

variable "zone_detector_task_memory" {
  description = "Zone-detector task memory (MiB). NOT confirmed against staging's real ninja-zone-detector:3 task definition -- see zone_detector_task_cpu."
  type        = number
  default     = 8192
}

variable "zone_detector_weights_s3_uri" {
  description = "Optional direct s3://bucket/key to the zone-detector's YOLO weights. When set, passed to the detector as MODEL_WEIGHTS_S3, which the service's own code prefers over an SSM lookup (lower-latency, and avoids any SSM-reachability assumption). Left unset by default: production's private subnets do have NAT (unlike staging's GPU subnet), so the WEIGHTS_SSM_PARAM fallback already works; set this later as a pure optimization once the real S3 key is known, no new PR needed."
  type        = string
  default     = null
}

variable "aws_account_id" {
  description = "AWS account ID hosting both staging and production (confirmed via Phase 0 audit, 2026-10-07)."
  type        = string
  default     = "223643972423"
}

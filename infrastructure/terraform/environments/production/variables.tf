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

variable "aws_account_id" {
  description = "AWS account ID hosting both staging and production (confirmed via Phase 0 audit, 2026-10-07)."
  type        = string
  default     = "223643972423"
}

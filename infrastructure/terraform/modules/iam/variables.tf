variable "environment" {
  type = string
}

variable "secret_arns" {
  description = "ARNs the ECS task execution role needs secretsmanager:GetSecretValue on (injected into the container as `secrets`)."
  type        = list(string)
}

variable "s3_bucket_arn" {
  description = "Production file-storage bucket ARN the task role needs read/write on."
  type        = string
}

variable "zone_detector_weights_ssm_param_arn" {
  description = "SSM parameter ARN the task role needs ssm:GetParameter on, for the zone detector's weights-location pointer (Phase 8). Scoped per-environment so this never overlaps staging's own, separately-granted parameter."
  type        = string
}

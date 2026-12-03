variable "environment" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "public_subnet_ids" {
  type = list(string)
}

variable "security_group_id" {
  type = string
}

variable "app_port" {
  type    = number
  default = 3000
}

variable "health_check_path" {
  type    = string
  default = "/health"
}

variable "additional_security_group_ids" {
  description = "Extra security groups for the ALB (the 443-ingress group)."
  type        = list(string)
  default     = []
}

variable "https_listener_enabled" {
  description = "Create the 443 HTTPS listener (origin HTTPS step 1)."
  type        = bool
  default     = false
}

variable "https_certificate_arn" {
  description = "ACM certificate (ALB region) for the origin hostname. Required when https_listener_enabled."
  type        = string
  default     = null
}

variable "http_default_action" {
  description = "Port 80 default action: forward (to web) or deny (fixed 403; listener rules such as /ace/* still apply)."
  type        = string
  default     = "forward"

  validation {
    condition     = contains(["forward", "deny"], var.http_default_action)
    error_message = "http_default_action must be \"forward\" or \"deny\"."
  }
}

variable "environment" {
  type = string
}

variable "alb_dns_name" {
  type = string
}

variable "origin_protocol_policy" {
  description = "CloudFront -> ALB protocol: http-only (today) or https-only."
  type        = string
  default     = "http-only"

  validation {
    condition     = contains(["http-only", "https-only"], var.origin_protocol_policy)
    error_message = "origin_protocol_policy must be \"http-only\" or \"https-only\"."
  }
}

variable "origin_domain_name" {
  description = "Origin hostname (CNAME to the ALB, covered by its ACM certificate). Used when https-only."
  type        = string
  default     = null
}

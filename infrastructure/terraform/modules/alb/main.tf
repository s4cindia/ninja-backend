# Production ALB -- HTTP only (port 80), no HTTPS listener. Per the
# approved rollout plan's domain decision (CloudFront's own auto-generated
# domain, no custom domain/ACM cert), there's no certificate to attach to an
# HTTPS listener here. CloudFront (Phase 6) terminates the public HTTPS
# connection with its own built-in certificate and talks to this ALB over
# plain HTTP internally -- the same pattern the frontend's own (previously
# unreachable) production config already assumed, per its own
# "don't hit the ALB directly, use CloudFront -- causes CORS issues"
# comment. The ALB's security group (Phase 2) still allows 443 ingress for
# future flexibility if a custom domain is added later; this module just
# doesn't create a listener on it yet.

resource "aws_lb" "this" {
  name               = "ninja-${var.environment}-alb"
  internal           = false
  load_balancer_type = "application"
  # A second group carries the 443 ingress: a prefix-list rule counts every list entry
  # against the per-group rule quota, so 80 and 443 can't share one group.
  security_groups = concat([var.security_group_id], var.additional_security_group_ids)
  subnets         = var.public_subnet_ids

  tags = {
    Name = "ninja-${var.environment}-alb"
  }
}

resource "aws_lb_target_group" "web" {
  name        = "ninja-${var.environment}-web-tg"
  port        = var.app_port
  protocol    = "HTTP"
  vpc_id      = var.vpc_id
  target_type = "ip" # Fargate tasks register by IP, not instance ID.

  health_check {
    path                = var.health_check_path
    protocol            = "HTTP"
    matcher             = "200"
    interval            = 30
    timeout             = 10
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = {
    Name = "ninja-${var.environment}-web-tg"
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"

  # "forward": everything to web (today). "deny": 403 unless a listener rule
  # matches (production keeps its /ace/* rule here until service discovery).
  dynamic "default_action" {
    for_each = var.http_default_action == "forward" ? [1] : []
    content {
      type             = "forward"
      target_group_arn = aws_lb_target_group.web.arn
    }
  }

  dynamic "default_action" {
    for_each = var.http_default_action == "deny" ? [1] : []
    content {
      type = "fixed-response"
      fixed_response {
        content_type = "text/plain"
        message_body = "Forbidden"
        status_code  = "403"
      }
    }
  }

  lifecycle {
    precondition {
      condition     = var.http_default_action == "forward" || var.https_listener_enabled
      error_message = "Port 80 can only stop forwarding to web once the HTTPS listener exists (https_listener_enabled)."
    }
  }
}

# Origin HTTPS: CloudFront -> ALB over TLS, with an ACM certificate (in the
# ALB's region) for the origin hostname. Created only when enabled; the
# count keys on the flag, not the certificate, because the certificate may
# come from a sensitive value (an SSM parameter) that can't drive a count.
resource "aws_lb_listener" "https" {
  count = var.https_listener_enabled ? 1 : 0

  load_balancer_arn = aws_lb.this.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.https_certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.web.arn
  }

  lifecycle {
    precondition {
      condition     = var.https_certificate_arn != null
      error_message = "The HTTPS listener needs https_certificate_arn."
    }
  }
}

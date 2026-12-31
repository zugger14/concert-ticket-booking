output "cloudfront_url" {
  description = "Global HTTPS entry point served via CloudFront CDN (React SPA + /api/*)"
  value       = "https://${aws_cloudfront_distribution.main.domain_name}"
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution ID (for cache invalidation on frontend deploy)"
  value       = aws_cloudfront_distribution.main.id
}

output "frontend_s3_bucket" {
  description = "Private S3 bucket to sync frontend/dist/ into"
  value       = aws_s3_bucket.frontend.bucket
}

output "alb_dns_name" {
  description = "Backend Application Load Balancer DNS name"
  value       = aws_lb.api.dns_name
}

output "ecr_repository_url" {
  description = "ECR URL for pushing the backend Docker image"
  value       = aws_ecr_repository.backend.repository_url
}

output "database_endpoint" {
  description = "Active PostgreSQL endpoint (RDS Proxy in prod, RDS primary in dev)"
  value       = local.effective_db_host
}

output "read_replica_endpoint" {
  description = "Optional RDS PostgreSQL read replica endpoint (prod)"
  value       = var.enable_read_replica ? aws_db_instance.read_replica[0].address : null
}

output "redis_endpoint" {
  description = "Optional ElastiCache Redis primary endpoint (prod)"
  value       = var.enable_redis ? aws_elasticache_replication_group.redis[0].primary_endpoint_address : null
}

output "sqs_booking_events_url" {
  description = "SQS queue URL for async post-booking side effects"
  value       = aws_sqs_queue.booking_events.url
}

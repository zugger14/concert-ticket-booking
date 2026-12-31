# ==============================================================================
# Read Cache & SSE Pub/Sub (ElastiCache Redis) + Async Outbox Queue (SQS + DLQ)
# ==============================================================================

resource "aws_elasticache_subnet_group" "redis" {
  count      = var.enable_redis ? 1 : 0
  name       = "${local.name_prefix}-redis-subnets"
  subnet_ids = aws_subnet.private_data[*].id
}

# Redis serves two critical scale roles in production:
# 1. Caches GET /api/tickets (1-2s TTL) to absorb 95%+ read traffic at 50k concurrent users.
# 2. Acts as Redis Pub/Sub backbone to fan out SSE live updates across all ECS API pods.
resource "aws_elasticache_replication_group" "redis" {
  count                      = var.enable_redis ? 1 : 0
  replication_group_id       = "${local.name_prefix}-redis"
  description                = "Catalog read cache and SSE Pub/Sub bus for Concert Ticket Booking"
  engine                     = "redis"
  engine_version             = "7.1"
  node_type                  = var.redis_node_type
  num_cache_clusters         = var.environment == "prod" ? 2 : 1
  port                       = 6379
  subnet_group_name          = aws_elasticache_subnet_group.redis[0].name
  security_group_ids         = [aws_security_group.redis.id]
  at_rest_encryption_enabled = true
  transit_encryption_enabled = true
  automatic_failover_enabled = var.environment == "prod"
  multi_az_enabled           = var.environment == "prod"
  auto_minor_version_upgrade = true
}

# Dead-Letter Queue captures failed post-booking side-effect jobs for replay & alerting.
resource "aws_sqs_queue" "booking_events_dlq" {
  name                      = "${local.name_prefix}-booking-events-dlq"
  message_retention_seconds = 1209600 # 14 days
  sqs_managed_sse_enabled   = true
}

# Decouples confirmation emails, QR ticket PDFs, and analytics from checkout so p95 stays < 500ms.
resource "aws_sqs_queue" "booking_events" {
  name                       = "${local.name_prefix}-booking-events"
  visibility_timeout_seconds = 60
  message_retention_seconds  = 345600 # 4 days
  sqs_managed_sse_enabled    = true

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.booking_events_dlq.arn
    maxReceiveCount     = 5
  })
}

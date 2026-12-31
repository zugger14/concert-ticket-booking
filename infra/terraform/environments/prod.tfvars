# Production 99.99% HA / 1M DAU / 50k concurrent profile
# Enables 3-AZ VPC + per-AZ NAT, RDS Multi-AZ (RPO = 0), RDS Proxy pooling, Read Replica,
# ElastiCache Redis (Multi-AZ), CloudFront CDN + WAF, Auto-Scaled ECS Fargate, and p95 < 500ms SLO alarms.

environment        = "prod"
aws_region         = "us-east-1"
az_count           = 3
single_nat_gateway = false

ecs_cpu           = 1024
ecs_memory        = 2048
ecs_desired_count = 6
ecs_min_capacity  = 6
ecs_max_capacity  = 60

db_instance_class    = "db.r6g.large"
db_allocated_storage = 100
enable_multi_az      = true
enable_rds_proxy     = true
enable_read_replica  = true

enable_redis            = true
redis_node_type         = "cache.r6g.large"
enable_waf              = true
waf_rate_limit_per_5min = 600
log_retention_days      = 30

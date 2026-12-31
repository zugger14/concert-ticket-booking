# Low-cost development / demo profile
# Still demonstrates VPC isolation, CloudFront CDN, S3 OAC, WAF, ALB, ECS Fargate, RDS Postgres, SQS, and CloudWatch.

environment        = "dev"
aws_region         = "us-east-1"
az_count           = 2
single_nat_gateway = true

ecs_cpu           = 512
ecs_memory        = 1024
ecs_desired_count = 2
ecs_min_capacity  = 2
ecs_max_capacity  = 6

db_instance_class    = "db.t4g.micro"
db_allocated_storage = 20
enable_multi_az      = false
enable_rds_proxy     = false
enable_read_replica  = false

enable_redis            = false
enable_waf              = true
waf_rate_limit_per_5min = 1000
log_retention_days      = 14

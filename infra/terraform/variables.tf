variable "project_name" {
  description = "Short slug used to prefix all AWS resources"
  type        = string
  default     = "concert-tickets"
}

variable "environment" {
  description = "Deployment profile: dev (low-cost demo) or prod (99.99% Multi-AZ HA)"
  type        = string
  default     = "dev"

  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be either 'dev' or 'prod'."
  }
}

variable "aws_region" {
  description = "Event home AWS region (single-leader authoritative write region)"
  type        = string
  default     = "us-east-1"
}

variable "vpc_cidr" {
  description = "CIDR block for the application VPC"
  type        = string
  default     = "10.20.0.0/16"
}

variable "az_count" {
  description = "Number of Availability Zones (2 for dev, 3 for prod 99.99% HA)"
  type        = number
  default     = 2
}

variable "single_nat_gateway" {
  description = "Use 1 shared NAT Gateway in dev to cut costs; set false in prod for 1 NAT per AZ"
  type        = bool
  default     = true
}

# --- Compute (ECS Fargate) ---

variable "backend_image_tag" {
  description = "Docker image tag in ECR to deploy for the Node.js API"
  type        = string
  default     = "latest"
}

variable "ecs_cpu" {
  description = "Fargate CPU units per API task (512 = 0.5 vCPU, 1024 = 1 vCPU)"
  type        = number
  default     = 512
}

variable "ecs_memory" {
  description = "Fargate memory (MiB) per API task"
  type        = number
  default     = 1024
}

variable "ecs_desired_count" {
  description = "Baseline number of stateless API tasks"
  type        = number
  default     = 2
}

variable "ecs_min_capacity" {
  description = "Minimum API tasks for Auto Scaling"
  type        = number
  default     = 2
}

variable "ecs_max_capacity" {
  description = "Maximum API tasks for Auto Scaling during 50k peak bursts"
  type        = number
  default     = 10
}

# --- Database (RDS PostgreSQL 16 + RDS Proxy + Read Replica) ---

variable "db_instance_class" {
  description = "RDS PostgreSQL instance class"
  type        = string
  default     = "db.t4g.micro"
}

variable "db_allocated_storage" {
  description = "Initial RDS storage in GB"
  type        = number
  default     = 20
}

variable "db_name" {
  description = "PostgreSQL database name"
  type        = string
  default     = "tickets"
}

variable "db_username" {
  description = "PostgreSQL master username"
  type        = string
  default     = "tickets_admin"
}

variable "enable_multi_az" {
  description = "Enable RDS Multi-AZ synchronous standby (RPO = 0, failover < 30s)"
  type        = bool
  default     = false
}

variable "enable_rds_proxy" {
  description = "Enable RDS Proxy for connection pooling under high concurrency"
  type        = bool
  default     = false
}

variable "enable_read_replica" {
  description = "Provision an asynchronous RDS PostgreSQL read replica for catalog reads"
  type        = bool
  default     = false
}

# --- Caching & Edge Security ---

variable "enable_redis" {
  description = "Provision ElastiCache Redis cluster for 1-2s catalog caching & SSE Pub/Sub fan-out"
  type        = bool
  default     = false
}

variable "redis_node_type" {
  description = "ElastiCache Redis node type"
  type        = string
  default     = "cache.t4g.micro"
}

variable "enable_waf" {
  description = "Attach AWS WAFv2 rate-limiting rules to CloudFront to stop bots & scalpers"
  type        = bool
  default     = true
}

variable "waf_rate_limit_per_5min" {
  description = "Max requests per IP per 5 minutes allowed by CloudFront WAF"
  type        = number
  default     = 1000
}

variable "log_retention_days" {
  description = "CloudWatch Logs retention in days"
  type        = number
  default     = 14
}

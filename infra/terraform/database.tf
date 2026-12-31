# ==============================================================================
# Authoritative Transactional Database (RDS PostgreSQL 16 + Multi-AZ + RDS Proxy)
# ==============================================================================

resource "aws_db_subnet_group" "postgres" {
  name       = "${local.name_prefix}-postgres-subnets"
  subnet_ids = aws_subnet.private_data[*].id

  tags = {
    Name = "${local.name_prefix}-postgres-subnets"
  }
}

resource "random_password" "db_password" {
  length  = 24
  special = false
}

# Primary RDS PostgreSQL 16 instance.
# In prod (`enable_multi_az = true`), AWS maintains a synchronous standby in a second AZ
# providing RPO = 0 and automated failover in < 30s to support the 99.99% availability target.
resource "aws_db_instance" "primary" {
  identifier                   = "${local.name_prefix}-pg-primary"
  engine                       = "postgres"
  engine_version               = "16"
  instance_class               = var.db_instance_class
  allocated_storage            = var.db_allocated_storage
  max_allocated_storage        = var.db_allocated_storage * 4
  storage_type                 = "gp3"
  storage_encrypted            = true
  db_name                      = var.db_name
  username                     = var.db_username
  password                     = random_password.db_password.result
  db_subnet_group_name         = aws_db_subnet_group.postgres.name
  vpc_security_group_ids       = [aws_security_group.rds.id]
  multi_az                     = var.enable_multi_az
  publicly_accessible          = false
  backup_retention_period      = var.environment == "prod" ? 14 : 3
  copy_tags_to_snapshot        = true
  deletion_protection          = var.environment == "prod"
  skip_final_snapshot          = var.environment != "prod"
  final_snapshot_identifier    = var.environment == "prod" ? "${local.name_prefix}-pg-final" : null
  auto_minor_version_upgrade   = true
  apply_immediately            = var.environment != "prod"
  performance_insights_enabled = true

  tags = {
    Name = "${local.name_prefix}-pg-primary"
  }
}

# Optional asynchronous Read Replica for read-heavy catalog traffic (enabled in prod).
resource "aws_db_instance" "read_replica" {
  count                        = var.enable_read_replica ? 1 : 0
  identifier                   = "${local.name_prefix}-pg-replica"
  replicate_source_db          = aws_db_instance.primary.identifier
  instance_class               = var.db_instance_class
  storage_encrypted            = true
  vpc_security_group_ids       = [aws_security_group.rds.id]
  publicly_accessible          = false
  skip_final_snapshot          = true
  auto_minor_version_upgrade   = true
  performance_insights_enabled = true

  tags = {
    Name = "${local.name_prefix}-pg-replica"
  }
}

# Secrets Manager secret storing structured DB credentials (required by RDS Proxy).
resource "aws_secretsmanager_secret" "db_credentials" {
  name_prefix             = "${local.name_prefix}-db-creds-"
  description             = "PostgreSQL master credentials for Concert Ticket Booking API"
  recovery_window_in_days = var.environment == "prod" ? 30 : 0
}

resource "aws_secretsmanager_secret_version" "db_credentials" {
  secret_id = aws_secretsmanager_secret.db_credentials.id
  secret_string = jsonencode({
    username = var.db_username
    password = random_password.db_password.result
    engine   = "postgres"
    host     = aws_db_instance.primary.address
    port     = aws_db_instance.primary.port
    dbname   = var.db_name
  })
}

# --- RDS Proxy (Connection Pooling for 50k Concurrent Users) ---

resource "aws_iam_role" "rds_proxy" {
  count = var.enable_rds_proxy ? 1 : 0
  name  = "${local.name_prefix}-rds-proxy-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "rds.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "rds_proxy_secrets" {
  count = var.enable_rds_proxy ? 1 : 0
  name  = "${local.name_prefix}-rds-proxy-secrets"
  role  = aws_iam_role.rds_proxy[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
      Resource = [aws_secretsmanager_secret.db_credentials.arn]
    }]
  })
}

resource "aws_db_proxy" "postgres" {
  count                  = var.enable_rds_proxy ? 1 : 0
  name                   = "${local.name_prefix}-pg-proxy"
  engine_family          = "POSTGRESQL"
  role_arn               = aws_iam_role.rds_proxy[0].arn
  vpc_subnet_ids         = aws_subnet.private_data[*].id
  vpc_security_group_ids = [aws_security_group.rds_proxy.id]
  require_tls            = true
  idle_client_timeout    = 1800

  auth {
    auth_scheme = "SECRETS"
    iam_auth    = "DISABLED"
    secret_arn  = aws_secretsmanager_secret.db_credentials.arn
  }

  depends_on = [aws_secretsmanager_secret_version.db_credentials]
}

resource "aws_db_proxy_default_target_group" "postgres" {
  count         = var.enable_rds_proxy ? 1 : 0
  db_proxy_name = aws_db_proxy.postgres[0].name

  connection_pool_config {
    max_connections_percent      = 90
    max_idle_connections_percent = 50
    connection_borrow_timeout    = 120
  }
}

resource "aws_db_proxy_target" "postgres" {
  count                  = var.enable_rds_proxy ? 1 : 0
  db_instance_identifier = aws_db_instance.primary.identifier
  db_proxy_name          = aws_db_proxy.postgres[0].name
  target_group_name      = aws_db_proxy_default_target_group.postgres[0].name
}

# Full DATABASE_URL injected securely into ECS Fargate tasks at runtime.
# Automatically points to RDS Proxy when enabled, or directly to RDS primary in low-cost dev.
locals {
  effective_db_host = var.enable_rds_proxy ? aws_db_proxy.postgres[0].endpoint : aws_db_instance.primary.address
}

resource "aws_secretsmanager_secret" "database_url" {
  name_prefix             = "${local.name_prefix}-database-url-"
  description             = "Runtime DATABASE_URL for Node.js PostgresBookingStore"
  recovery_window_in_days = var.environment == "prod" ? 30 : 0
}

resource "aws_secretsmanager_secret_version" "database_url" {
  secret_id     = aws_secretsmanager_secret.database_url.id
  secret_string = "postgres://${var.db_username}:${random_password.db_password.result}@${local.effective_db_host}:5432/${var.db_name}?sslmode=require"
}

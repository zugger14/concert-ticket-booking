# ==============================================================================
# Observability & SLO Alerting (p95 < 500ms Latency & 99.99% Availability)
# ==============================================================================

resource "aws_cloudwatch_log_group" "backend" {
  name              = "/ecs/${local.name_prefix}-backend"
  retention_in_days = var.log_retention_days
}

# SLO Alarm 1: Alert if booking/API target p95 response time exceeds 500ms (0.5s)
resource "aws_cloudwatch_metric_alarm" "api_p95_latency" {
  alarm_name          = "${local.name_prefix}-api-p95-latency-high"
  alarm_description   = "Triggers when ALB TargetResponseTime p95 exceeds the 500ms SLO target"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "TargetResponseTime"
  extended_statistic  = "p95"
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0.5 # 500 ms
  period              = 60
  evaluation_periods  = 3
  treat_missing_data  = "notBreaching"

  dimensions = {
    LoadBalancer = aws_lb.api.arn_suffix
    TargetGroup  = aws_lb_target_group.api.arn_suffix
  }
}

# SLO Alarm 2: Alert on elevated HTTP 5xx server errors (protects 99.99% availability budget)
resource "aws_cloudwatch_metric_alarm" "api_5xx_errors" {
  alarm_name          = "${local.name_prefix}-api-5xx-high"
  alarm_description   = "Triggers when backend HTTP 5xx errors indicate service degradation"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  statistic           = "Sum"
  comparison_operator = "GreaterThanThreshold"
  threshold           = 5
  period              = 60
  evaluation_periods  = 2
  treat_missing_data  = "notBreaching"

  dimensions = {
    LoadBalancer = aws_lb.api.arn_suffix
    TargetGroup  = aws_lb_target_group.api.arn_suffix
  }
}

# SLO Alarm 3: Alert when RDS PostgreSQL CPU exceeds 80%
resource "aws_cloudwatch_metric_alarm" "rds_cpu_high" {
  alarm_name          = "${local.name_prefix}-rds-cpu-high"
  alarm_description   = "Triggers when primary PostgreSQL CPU utilization stays above 80%"
  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  statistic           = "Average"
  comparison_operator = "GreaterThanThreshold"
  threshold           = 80
  period              = 60
  evaluation_periods  = 3
  treat_missing_data  = "notBreaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.primary.identifier
  }
}

# SLO Alarm 4: Alert if any post-booking job lands in the SQS Dead-Letter Queue
resource "aws_cloudwatch_metric_alarm" "sqs_dlq_messages" {
  alarm_name          = "${local.name_prefix}-sqs-dlq-not-empty"
  alarm_description   = "Triggers when failed post-booking side-effect jobs accumulate in the DLQ"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  statistic           = "Sum"
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  period              = 60
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  dimensions = {
    QueueName = aws_sqs_queue.booking_events_dlq.name
  }
}

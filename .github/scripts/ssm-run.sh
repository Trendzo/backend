#!/usr/bin/env bash
# usage: ssm-run.sh <instance-id> <shell command>
# Runs the command on the instance through SSM, streams its output into the job log, and exits
# non-zero unless SSM reports Success. Used by the deploy workflows so that whatever the server
# decides (health check, migration check, rollback) shows up as the GitHub run's status.
set -uo pipefail
INSTANCE=${1:?instance id}; shift
PARAMS=$(jq -n --arg c "$*" '{commands: [$c]}')
CID=$(aws ssm send-command --instance-ids "$INSTANCE" --document-name AWS-RunShellScript \
  --timeout-seconds 1200 --parameters "$PARAMS" --query Command.CommandId --output text) || exit 1
S=Pending
for _ in $(seq 1 260); do
  S=$(aws ssm get-command-invocation --command-id "$CID" --instance-id "$INSTANCE" --query Status --output text 2>/dev/null || echo Pending)
  case "$S" in Success|Failed|TimedOut|Cancelled|Cancelling) break;; esac
  sleep 5
done
echo "----- server output -----"
aws ssm get-command-invocation --command-id "$CID" --instance-id "$INSTANCE" --query StandardOutputContent --output text
ERR=$(aws ssm get-command-invocation --command-id "$CID" --instance-id "$INSTANCE" --query StandardErrorContent --output text)
[ -z "$ERR" ] || { echo "----- server stderr -----"; echo "$ERR"; }
echo "----- SSM status: $S -----"
[ "$S" = "Success" ]

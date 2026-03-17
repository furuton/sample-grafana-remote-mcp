#!/bin/bash
# MCP Auth Proxy - Gets OAuth token and starts mcp-remote with it
# This script obtains a client_credentials token from Cognito and
# proxies the MCP connection through mcp-remote
#
# Required environment variables:
#   MCP_TOKEN_ENDPOINT  - Cognito OAuth2 token endpoint URL
#   MCP_CLIENT_ID       - Cognito app client ID
#   MCP_CLIENT_SECRET   - Cognito app client secret
#   MCP_ENDPOINT_URL    - MCP server endpoint URL (CloudFront)
#
# Optional:
#   MCP_SCOPE           - OAuth scopes (default: "mcp-server/read mcp-server/write")

set -euo pipefail

# Load .env from project root if it exists
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ -f "$PROJECT_ROOT/.env" ]; then
  set -a
  source "$PROJECT_ROOT/.env"
  set +a
fi

# Validate required variables
for var in MCP_TOKEN_ENDPOINT MCP_CLIENT_ID MCP_CLIENT_SECRET MCP_ENDPOINT_URL; do
  if [ -z "${!var:-}" ]; then
    echo "Error: $var is not set. See .env.example for required variables." >&2
    exit 1
  fi
done

SCOPE="${MCP_SCOPE:-mcp-server/read mcp-server/write}"

# Get access token
TOKEN=$(curl -s -X POST "$MCP_TOKEN_ENDPOINT" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=client_credentials&client_id=$MCP_CLIENT_ID&client_secret=$MCP_CLIENT_SECRET&scope=$SCOPE" \
  | python3 -c "import sys,json; print(json.load(sys.stdin)['access_token'])")

if [ -z "$TOKEN" ]; then
  echo "Failed to obtain access token" >&2
  exit 1
fi

# Use npx mcp-remote with the token as header
exec npx -y mcp-remote "$MCP_ENDPOINT_URL" --header "Authorization: Bearer $TOKEN"

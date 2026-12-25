const SECRET_TOKEN_REGEX = /perry_v1_[A-Za-z0-9_-]+/g;
const GITHUB_TOKEN_REGEX =
  /(?<![A-Za-z0-9])(?:ghp_|github_pat_|ghs_|gho_|ghu_)[A-Za-z0-9_]+/g;
const URL_USERINFO_REGEX = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/"']+@/g;

export function redactUrlAndSecrets(text: string): string {
  return text
    .replace(URL_USERINFO_REGEX, "$1[REDACTED]@")
    .replace(SECRET_TOKEN_REGEX, "perry_v1_[REDACTED]")
    .replace(GITHUB_TOKEN_REGEX, "[REDACTED]");
}

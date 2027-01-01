export const maximumYaml = 256 * 1024;
export const sensitive =
  /PASS|PWD|SECRET|TOKEN|KEY|CREDENTIAL|AUTH|PRIVATE|COOKIE|DSN|CONN(?:ECTION)?_?STR(?:ING)?|(?:DATABASE|DB|REDIS|MONGO(?:DB)?|POSTGRES(?:QL)?|PG|MYSQL|MARIADB|AMQP|RABBITMQ|BROKER|JDBC|SQLALCHEMY)_(?:URL|URI)/i;
// Start once per scheme candidate so long daemon.json strings stay linear.
const sensitiveUri =
  /(?:^|[^a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;
const sensitiveParam =
  /(?:^|[;&?\s])(?:password|passwd|pwd|secret|token|access_token|api_key|apikey|auth)=[^\s;&]+/i;
const sensitiveAuthHeader = /^\s*(?:bearer|basic)\s+\S+/i;
const sensitivePem = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

export function isSensitiveValue(value: string): boolean {
  return (
    sensitiveUri.test(value) ||
    sensitiveParam.test(value) ||
    sensitiveAuthHeader.test(value) ||
    sensitivePem.test(value)
  );
}

export function isSensitiveEnv(key: string, value = ""): boolean {
  return sensitive.test(key) || (value !== "" && isSensitiveValue(value));
}

export function analyzeComposeWarnings(yaml: string): string[] {
  const text = yaml.replace(/^[ \t]*#.*$/gm, "").replace(/["']/g, "");
  const warnings: string[] = [];
  if (/\bprivileged\s*:\s*true\b/i.test(text))
    warnings.push("容器启用了特权模式，可访问宿主机设备。");
  if (/\bnetwork_mode\s*:\s*host\b/i.test(text))
    warnings.push("容器使用宿主机网络。");
  if (/\bpid\s*:\s*host\b/i.test(text))
    warnings.push("容器共享宿主机进程命名空间。");
  if (
    /(?:^|[\s,\[]|-)\/(?:\s*:\s*\/)|\bsource\s*:\s*\/(?=\s|[,}]|$)/m.test(text)
  )
    warnings.push("容器挂载了宿主机根目录 /。");
  if (
    /0\.0\.0\.0:(?:\d+:)?(?:3306|5432|6379|27017)\b/.test(text) ||
    (/\bhost_ip\s*:\s*0\.0\.0\.0\b/.test(text) &&
      /\b(?:published|target)\s*:\s*(?:3306|5432|6379|27017)\b/.test(text))
  )
    warnings.push("数据库端口暴露在所有网络接口（0.0.0.0）。");
  return warnings;
}

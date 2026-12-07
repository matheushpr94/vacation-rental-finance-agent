/**
 * Cliente LLM opcional.
 *   - padrão: SDK oficial da Anthropic (precisa de ANTHROPIC_API_KEY)
 *   - LLM_BACKEND=claude-cli: usa o Claude Code CLI (`claude -p`), para quem tem assinatura e não tem
 *     API key. Sem ferramentas, sem sessão salva, mesmo modelo.
 * Sem nenhum dos dois, retorna null e o sistema usa só o fallback determinístico.
 */
export async function createAnthropicLLM({
  apiKey = process.env.ANTHROPIC_API_KEY,
  model = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5',
  maxTokens = 800,
  timeoutMs = 30_000,
} = {}) {
  if (!apiKey) return null;
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey, timeout: timeoutMs, maxRetries: 1 });
  return async function llm(prompt) {
    const msg = await client.messages.create({
      model,
      max_tokens: maxTokens,
      temperature: 0,
      messages: [{ role: 'user', content: prompt }],
    });
    return msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  };
}

/** Backend via Claude Code CLI. Devolve só o texto da resposta (o parser faz o resto, igual à API). */
export async function createClaudeCliLLM({
  bin = process.env.CLAUDE_BIN || 'claude',
  model = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5',
  timeoutMs = 60_000,
} = {}) {
  const { spawnSync } = await import('node:child_process');
  const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  if (probe.status !== 0) return null;
  const usage = { calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 };
  async function llm(prompt) {
    const r = spawnSync(bin, ['-p', prompt, '--model', model, '--output-format', 'json', '--no-session-persistence',
      '--system-prompt', 'Você é um extrator de dados. Siga exatamente o formato pedido. Não use ferramentas.',
      '--disallowedTools', 'Bash,Edit,Write,Read,WebFetch,WebSearch,Glob,Grep,Task'], { encoding: 'utf8', timeout: timeoutMs });
    if (r.status !== 0) throw new Error(`claude-cli falhou: ${(r.stderr || r.stdout || '').slice(0, 200)}`);
    const j = JSON.parse(r.stdout);
    usage.calls++; usage.input_tokens += j.usage?.input_tokens || 0; usage.output_tokens += j.usage?.output_tokens || 0; usage.cost_usd += j.total_cost_usd || 0;
    return j.result;
  }
  llm.usage = usage;
  llm.model = model;
  return llm;
}

/** Escolhe o backend: LLM_BACKEND=claude-cli força o CLI; senão API key; senão null. */
export async function createLLM() {
  if (process.env.LLM_BACKEND === 'claude-cli') return createClaudeCliLLM();
  return createAnthropicLLM();
}

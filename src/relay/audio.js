// GAP-054 · POST /v1/audio/{speech,transcriptions,translations}.
// JSON speech / multipart STT parsing, fixed audio pricing (optionally refined
// by upstream audio usage) and the deterministic echo; channel/key/quota/logging
// come from relay/pipeline.js.
import { json } from '../lib.js';
import * as pricing from '../model_pricing.js';
import { REQUEST_ID_HEADER, upstreamRequestIdFromHeaders } from '../request_id.js';
import {
  normalizeSpeechRequest, normalizeSttRequest, planAudioCharge, buildLocalSttResponse,
  audioResponseError, extractAudioUsage, echoSpeechBytes, speechContentType,
} from '../audio.js';
import {
  relayJsonError, relayLogDetail, relayUpstreamErrorResponse, runRelayPipeline,
} from './pipeline.js';
import { relayFetch } from './http.js';

export async function handleAudio(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, kindFlags, { deniesModel } = {}) {
  const requestId = headers[REQUEST_ID_HEADER] || '';
  const isSpeech = !!kindFlags.speech;
  const task = isSpeech ? 'speech' : (kindFlags.transcriptions ? 'transcriptions' : 'translations');
  const audioErr = (message, status, type = 'invalid_request_error', code) =>
    relayJsonError(headers, message, status, type, code);

  // Parse + validate BEFORE touching the wallet or an upstream. Speech is
  // JSON; STT is multipart — build a plain fields object from formData() while
  // keeping the File around so it can be re-posted upstream verbatim.
  let norm;
  let formData = null;
  let model;
  if (isSpeech) {
    const body = await request.json().catch(() => null);
    norm = normalizeSpeechRequest(body);
    if (!norm.ok) { await rateLease?.fail(); return audioErr(norm.message, 400); }
    model = norm.model;
  } else {
    try {
      formData = await request.formData();
    } catch {
      await rateLease?.fail();
      return audioErr('请求必须是 multipart/form-data', 400);
    }
    const f = formData.get('file');
    const fields = {
      model: formData.get('model'),
      prompt: formData.get('prompt') ?? undefined,
      language: formData.get('language') ?? undefined,
      response_format: formData.get('response_format') ?? undefined,
      temperature: formData.get('temperature') ?? undefined,
      file: f && typeof f === 'object' && typeof f.name === 'string'
        ? { name: f.name, type: f.type || '', size: f.size || 0 }
        : null,
    };
    norm = normalizeSttRequest(fields, task);
    if (!norm.ok) { await rateLease?.fail(); return audioErr(norm.message, 400); }
    model = norm.model;
  }

  if (!pricing.isKnownModel(model, pricingCfg)) {
    await rateLease?.fail();
    return audioErr(`unknown model: ${model}`, 400);
  }
  if (deniesModel(model)) {
    await rateLease?.fail();
    return audioErr('model not allowed for this token', 403, 'permission_error');
  }

  // Text input for the estimate: TTS uses `input`; STT uses the prompt hint
  // (upstream GetTokenCountMeta on AudioRequest counts CombineText=Input).
  const inputText = isSpeech ? norm.input : (norm.prompt || '');
  const audioNote = isSpeech
    ? `语音: ${norm.voice} | 格式: ${norm.responseFormat}`
    : `任务: ${task} | 格式: ${norm.responseFormat}`;

  const p = await runRelayPipeline({
    env, token, user, model, body: { input: inputText }, reserveBody: { input: inputText },
    pricingCfg, groupCtx, rateLease, headers, logRequest: request,
    protocol: 'openai', label: 'audio', fixedQuota: true,
    plan: (ctx) => {
      const plan = planAudioCharge({
        model, kind: task, inputText, groupRatio: groupCtx.ratio, cfg: pricingCfg,
      });
      if (!plan.ok) {
        return {
          ok: false, status: 400, message: plan.message, type: 'invalid_request_error',
          code: plan.reason === 'unknown_model' ? 'MODEL_NOT_FOUND' : undefined,
        };
      }
      headers['x-newapi-audio-kind'] = task;
      headers['x-newapi-audio-tokens'] = String(plan.prompt_tokens);
      headers['x-newapi-audio-quota'] = String(plan.quota);
      return { ok: true, quota: plan.quota, plan, audio: { settledQuota: plan.quota } };
    },
    // If the provider reported audio usage, refine the charge with the audio
    // token term; otherwise the deterministic plan stands.
    costFor: (ctx, usageObj) => {
      if (usageObj) {
        const refined = planAudioCharge({
          model, kind: task, inputText,
          audioInputTokens: usageObj.audioInput || 0,
          audioOutputTokens: usageObj.audioOutput || 0,
          groupRatio: groupCtx.ratio, cfg: pricingCfg,
        });
        if (refined.ok) ctx.plan.audio.settledQuota = refined.quota;
      }
      return ctx.plan.audio.settledQuota;
    },
    onSettled: (ctx, { cost }) => {
      headers['x-newapi-audio-quota'] = String(cost);
    },
    promptTokens: (ctx) => ctx.plan.plan.prompt_tokens,
    completionTokens: 0,
    logDetail: (ctx, note) => relayLogDetail({
      model, channelLabel: ctx.channelLabel, group: groupCtx.group, ratio: groupCtx.ratio,
      segments: [audioNote], keyNote: ctx.keyNote, note,
    }),
  });
  if (!p.ok) {
    await rateLease?.fail();
    return audioErr(p.message, p.status, p.type, p.code);
  }
  const {
    upstream, upstreamModel, upstreamKey, relayMeta,
    releaseReservation, bill: pipelineBill,
  } = p;
  // Historical audio bill(note, success, usageObj) signature.
  const bill = (note = '', success = true, usageObj = null) =>
    pipelineBill(usageObj, success, note);

  const endpoint = isSpeech ? '/v1/audio/speech'
    : (task === 'transcriptions' ? '/v1/audio/transcriptions' : '/v1/audio/translations');

  // ---------------- upstream passthrough ----------------
  if (upstream) {
    let r;
    try {
      const target = `${upstream.replace(/\/$/, '')}${endpoint}`;
      let init;
      if (isSpeech) {
        init = {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${upstreamKey}` },
          body: JSON.stringify({
            model: upstreamModel, input: norm.input, voice: norm.voice,
            response_format: norm.responseFormat, speed: norm.speed,
          }),
        };
      } else {
        // Re-post the multipart body verbatim, overriding only the model
        // (model_mapping) via a fresh FormData. Streaming the original file
        // through avoids re-reading it into Worker memory.
        const up = new FormData();
        up.set('model', upstreamModel);
        const file = formData.get('file');
        if (file && typeof file === 'object' && typeof file.arrayBuffer === 'function') {
          up.set('file', file, file.name);
        }
        if (norm.prompt) up.set('prompt', norm.prompt);
        if (norm.language) up.set('language', norm.language);
        up.set('response_format', norm.responseFormat);
        up.set('temperature', String(norm.temperature));
        init = { method: 'POST', headers: { authorization: `Bearer ${upstreamKey}` }, body: up };
      }
      r = await relayFetch(target, init, { env });
      relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(r.headers);
    } catch (e) {
      await releaseReservation();
      await rateLease?.fail();
      return audioErr('upstream error: ' + String(e.message || e), 502, 'api_error');
    }

    if (!r.ok) {
      const text = await r.text().catch(() => '');
      await releaseReservation();
      await rateLease?.fail();
      return relayUpstreamErrorResponse(headers, r, text);
    }

    const contentType = r.headers.get('content-type') || (isSpeech ? 'audio/mpeg' : 'application/json');
    const upHeaders = { ...headers, 'content-type': contentType };
    if (isSpeech) {
      // Binary audio: stream straight through, bill from the plan (or any
      // usage echoed in headers we can cheaply read).
      await bill(' | 上游透传');
      return new Response(r.body, { status: 200, headers: upHeaders });
    }
    // STT: JSON/text. Inspect small bodies for a soft error or usage envelope.
    const raw = await r.text();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* non-JSON 2xx: passthrough */ }
    const softError = audioResponseError(parsed);
    if (softError) {
      await releaseReservation();
      await rateLease?.fail();
      return new Response(raw, { status: 200, headers: upHeaders });
    }
    const usageObj = extractAudioUsage(parsed?.usage);
    await bill(' | 上游透传', true, usageObj.text || usageObj.audioOutput ? usageObj : null);
    return new Response(raw, { status: 200, headers: upHeaders });
  }

  // ---------------- offline deterministic echo ----------------
  if (isSpeech) {
    await bill(' | 离线回显');
    const bytes = echoSpeechBytes();
    return new Response(bytes, {
      status: 200,
      headers: { ...headers, 'content-type': speechContentType(norm.responseFormat) },
    });
  }
  const local = buildLocalSttResponse({ kind: task, responseFormat: norm.responseFormat });
  await bill(' | 离线回显');
  if (typeof local === 'string') {
    return new Response(local, { status: 200, headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' } });
  }
  return json(local, 200, headers);
}

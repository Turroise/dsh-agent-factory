// lib/sections.js — dynamic system prompt sections and per-turn cost-gate context renderer.
import * as gateMod from './gate.js';
import * as longTurnMod from './long-turn.js';
import * as gateWakeMod from './gate-wake.js';
import * as leadMod from './lead.js';
import {
  renderLeadSection,
  renderSubSection,
  renderLeadCharter,
  renderSubCharter,
  shouldGrantLead,
  shouldGrantSubPrompt,
  LEAD_REPLACEMENT,
  LEAD_RETIREMENT,
  SUB_REPLACEMENT,
  SUB_RETIREMENT,
  LEAD_CHARTER_REPLACEMENT,
  LEAD_CHARTER_RETIREMENT,
  SUB_CHARTER_REPLACEMENT2,
  SUB_CHARTER_RETIREMENT2,
} from './lead.js';

const COORDINATION_REPLACEMENT = leadMod.COORDINATION_REPLACEMENT || 'The agent coordination policy has been updated.';
const COORDINATION_RETIREMENT = leadMod.COORDINATION_RETIREMENT || 'The agent coordination policy no longer applies.';

export function createSectionManager({
  ctx,
  service,
  home,
  env,
  currentPolicy,
  pickIdentity,
  resolveProviderModel,
  getLongTurnService,
  logWarn,
}) {
  const sectionDisposers = new Map();

  function renderGateContext(sid, agent, assembleContext) {
    try {
      if (!gateMod.evaluateGateTurn) return '';
      const pol = currentPolicy();
      const status = service.status(sid);
      const eff = pickIdentity(status);
      if (!eff) return '';
      // DSH 0.4 removed modelSelection from AssembleContext; keep reading it when supplied
      // and fall back explicitly to the live agent route otherwise.
      const selection = assembleContext && typeof assembleContext === 'object' ? assembleContext.modelSelection : undefined;
      let route = resolveProviderModel(agent, selection);
      if (!route.provider) route = resolveProviderModel(agent);
      if (pol?.gate?.prompt?.skipLocalProviders !== false && route.provider
        && typeof gateMod.isLocalProvider === 'function' && gateMod.isLocalProvider(route.provider, pol)) {
        return '';
      }
      if (!route.provider) return '';
      const now = Date.now();
      const holidayData = typeof gateMod.holidaySnapshot === 'function'
        ? gateMod.holidaySnapshot(now, pol, env)
        : undefined;
      const longTurnService = getLongTurnService();
      const longTurn = (longTurnMod.longTurnStatusWithService && longTurnService)
        ? longTurnMod.longTurnStatusWithService(longTurnService, sid)
        : longTurnMod.longTurnStatus?.(ctx, sid);
      const { decision, line } = gateMod.evaluateGateTurn({
        identity: eff,
        provider: route.provider,
        model: route.model,
        now,
        policy: pol,
        holidayData,
        longTurn,
      });
      if (decision && decision.gated === true && decision.price !== 'cheap') {
        try {
          const wake = gateWakeMod.ensureLowPriceWake(ctx, { sessionId: sid, decision, log: logWarn });
          if (wake && typeof wake.then === 'function') wake.catch(() => {});
        } catch {
          /* optional watcher integration must never block prompt assembly */
        }
      }
      return typeof line === 'string' ? line : '';
    } catch {
      return '';
    }
  }

  function installSections(agent) {
    const sid = agent?.session?.header?.id;
    if (typeof sid !== 'string' || sid === '') return;
    if (sectionDisposers.has(sid)) return;
    const prompt = agent?.ctx?.systemPrompt;
    if (!prompt || typeof prompt.section !== 'function') {
      logWarn(`agent ${sid.slice(0, 8)} has no systemPrompt.section; identity section skipped`);
      return;
    }
    const disposers = [];
    const baseOrder = (() => {
      try {
        const value = prompt.getSectionOrder?.('PERSONA_SUFFIX_SECTION');
        return typeof value === 'number' && Number.isFinite(value) ? value : 150;
      } catch {
        return 150;
      }
    })();
    const register = (spec) => {
      try {
        disposers.push(prompt.section({ interpolate: false, ...spec }));
      } catch (error) {
        logWarn(`${spec.name} section registration failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };

    register({
      name: 'agent-identity:lead',
      order: baseOrder,
      replacement: LEAD_REPLACEMENT,
      retirement: LEAD_RETIREMENT,
      text: () => {
        try {
          const eff = pickIdentity(service.status(sid));
          if (!eff || !shouldGrantLead(eff, currentPolicy())) return '';
          return renderLeadSection(eff);
        } catch {
          return '';
        }
      },
    });

    register({
      name: 'agent-identity:role',
      order: baseOrder + 1,
      replacement: SUB_REPLACEMENT,
      retirement: SUB_RETIREMENT,
      text: () => {
        try {
          const eff = pickIdentity(service.status(sid));
          if (!eff || !shouldGrantSubPrompt(eff, currentPolicy())) return '';
          return renderSubSection(eff);
        } catch {
          return '';
        }
      },
    });

    register({
      name: 'agent-identity:lead-charter',
      order: baseOrder + 2,
      replacement: LEAD_CHARTER_REPLACEMENT,
      retirement: LEAD_CHARTER_RETIREMENT,
      text: () => {
        try {
          const eff = pickIdentity(service.status(sid));
          if (!eff || eff.role !== 'main') return '';
          const leadCfg = currentPolicy()?.identity?.lead ?? {};
          const charterEnabled = leadCfg.charterEnabled !== undefined ? leadCfg.charterEnabled : leadCfg.enabled;
          if (charterEnabled === false) return '';
          return renderLeadCharter(eff, { home, policy: currentPolicy(), env });
        } catch {
          return '';
        }
      },
    });

    register({
      name: 'agent-identity:sub-charter',
      order: baseOrder + 3,
      replacement: SUB_CHARTER_REPLACEMENT2,
      retirement: SUB_CHARTER_RETIREMENT2,
      text: () => {
        try {
          const eff = pickIdentity(service.status(sid));
          if (!eff || eff.role !== 'sub') return '';
          return renderSubCharter(eff, { home, policy: currentPolicy(), env });
        } catch {
          return '';
        }
      },
    });

    register({
      name: 'agent-identity:coordination',
      order: baseOrder + 4,
      replacement: COORDINATION_REPLACEMENT,
      retirement: COORDINATION_RETIREMENT,
      text: () => {
        try {
          const eff = pickIdentity(service.status(sid));
          if (!eff || (eff.role !== 'main' && eff.role !== 'sub')) return '';
          if (typeof leadMod.renderCoordinationSection !== 'function') return '';
          return leadMod.renderCoordinationSection(eff, currentPolicy());
        } catch {
          return '';
        }
      },
    });

    if (typeof prompt.context === 'function') {
      try {
        const order = Number.isFinite(currentPolicy()?.gate?.prompt?.contextOrder)
          ? currentPolicy().gate.prompt.contextOrder
          : 4711;
        disposers.push(prompt.context({
          name: 'agent-identity:cost-gate',
          order,
          text: (assembleContext) => renderGateContext(sid, agent, assembleContext),
        }));
      } catch (error) {
        logWarn(`cost-gate context registration failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    sectionDisposers.set(sid, disposers);
  }

  function disposeSections(sid) {
    const disposers = sectionDisposers.get(sid);
    if (!disposers) return;
    sectionDisposers.delete(sid);
    for (const dispose of disposers.reverse()) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* ignore */
      }
    }
  }

  function disposeAll() {
    for (const sid of [...sectionDisposers.keys()]) disposeSections(sid);
  }

  return { installSections, disposeSections, disposeAll, renderGateContext };
}

export default { createSectionManager };

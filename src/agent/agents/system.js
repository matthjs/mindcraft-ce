import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { BrainAgent, brainTools } from './brain.js';
import { validateArguments } from './structured.js';
import { RPAgent } from './rp.js';
import { TaskAgent } from './task.js';
import { MessageQueue } from '../message_queue.js';
import settings from '../settings.js';
import { getToolDefinitions } from '../commands/tool_registry.js';
import { responseProblem } from '../user_messages.js';

const near = (a,b) => {
    const tokens=s=>new Set(String(s).toLowerCase().split(/\W+/).filter(w=>w.length>2));
    const x=tokens(a),y=tokens(b);
    return x.size&&y.size?[...x].filter(w=>y.has(w)).length/Math.max(x.size,y.size)>=0.8:a===b;
};
export class AgentSystem {
    constructor(agent,{now=Date.now}={}) {
        this.agent=agent;this.now=now;this.queue=new MessageQueue();this.brain=new BrainAgent(agent,this.queue);
        this.rp=new RPAgent(agent);this.task=new TaskAgent(agent,this.queue);agent.taskAgent=this.task;
        this.pending=Promise.resolve();this.activeTask=null;this.generation=0;this.currentDirective=null;this.lastDirective=null;
        this.inbox=[];this.inboxTurn=null;
        this.ready=false;this.lastCheck=now();this.retasks=0;this.lastFingerprint='';this.lastSaid=null;
    }
    // An owner's stop ends the job for good: the open plan would otherwise resume after the next turn or restart.
    clearPlan() {
        try { writeFileSync(`./bots/${this.agent.name}/plan.md`,''); } catch {}
        this.planContinues=0;this.lastPlan=null;
    }
    // An owner's new order must not wait behind a long action or get lost when the turn ends: pin it at the top of
    // <task_plan> (open, so the plan loop keeps at it until the model rewrites the plan) and cut the running action
    // short, so the order is read at the next step. Quick questions (short, or ending in '?') do neither.
    ownerOrder(text, from=null) {
        const order=String(text||'').trim();
        if(order.length<40||/\?\s*$/.test(order)||/^(?:stop|cancel)\b/i.test(order)) return;
        const file=`./bots/${this.agent.name}/plan.md`;
        let plan='';
        try { plan=readFileSync(file,'utf8'); } catch {}
        plan=plan.split('\n').filter(line=>!line.startsWith('[ ] OWNER ORDER')).join('\n').trim();
        // The giver is part of the pinned line: with several owners (Banzai1943, John_Cover, dashboard) the bot
        // must be able to say who ordered what.
        const who=from?` from ${from}`:'';
        try { writeFileSync(file,`[ ] OWNER ORDER${who} (newest - do this first; then rewrite this whole plan with updatePlan, keeping "${who?who.slice(6):'the owner'}" on the steps that came from this order): ${order.slice(0,800)}\n${plan}`); } catch {}
        this.planContinues=0;
        if(this.task?.is_running&&!this.agent.isIdle?.()) Promise.resolve(this.agent.actions?.stop()).catch(()=>{});
    }
    cancelTask() {
        this.generation++;this.task.cancelTask();this.queue.clear();clearTimeout(this.wakeTimer);this.wakeTimer=null;
        this.agent.prompter?.cancelPending?.();this.pendingWake=null;
        if(this.currentDirective) this.lastDirective={...this.currentDirective,outcome:'stopped'};
        this.currentDirective=null;
    }
    async recordWorldEvent(note) {
        if (this.agent.prompter.use_brain) this.brain.message_history.push({ role: 'system', content: note });
        await this.agent.history.add('system', note);
        await this.agent.history.save();
    }
    handleMessage(source,message,shouldInterrupt=()=>false,maxResponses=settings.agent_max_steps??50) {
        if(maxResponses<=0) return Promise.resolve(false);
        const addressed=message.trim().replace(new RegExp(`^${String(this.agent.name).replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}[, ]+`,'i'),'');
        if(/^(?:stop|cancel|stop it|cancel that|stop now)[.!\s]*$/i.test(addressed)) {
            this.cancelTask();this.clearPlan();
            return Promise.resolve(this.agent.actions?.stop()).then(async()=>{await this.say(source,'Stopped.');return true;});
        }
        if(!this.agent.prompter.use_brain) {
            // A running conversation turn takes new messages between its steps, so an owner can redirect or
            // warn the bot without waiting for the whole job (up to agent_max_steps) to finish.
            const live=this.task;
            if(live?.is_running&&live.liveQueue&&!this.inboxTurn) {
                live.liveQueue.enqueue({source,message,type:'context',shouldInterrupt,maxResponses,generation:this.generation});
                // A private message to the bot needs an answer, not silence for as long as a long tool call runs
                // (gathering materials can take many minutes): cut the running action short so the next step
                // reads the message and replies. Public chat is separate (agent.publicChatReply) and never here.
                // Sleeping is left alone.
                // An owner's private message or a dashboard message cuts the running action short so the bot can answer (not other players' whispers, and not while sleeping).
                // Do not cut a death-drop recovery short (goToRememberedPlace picks the drops up, 5-minute clock).
                const label = String(this.agent.actions?.currentActionLabel || '');
                const busy=!this.agent.bot?.isSleeping&&this.agent.actions?.executing&&!/goToRememberedPlace|pickupNearbyItems/.test(label);
                if(/^\[(?:Private message to [^\]]*\(your owner\)|Dashboard message from ADMIN )/.test(String(message))&&busy)
                    Promise.resolve(this.agent.actions.stop()).catch(()=>{});
                // Any other player's private message also deserves a prompt answer instead of silence for the
                // whole length of a gatherMaterials/buildBlueprint call (Teemoplanter's /msg questions sat
                // unanswered until the action ended, 20 Dec 12:42-12:44 UTC). Cut the action too, at most once
                // per sender per 20 s so a spammer cannot keep stopping the work.
                else if(/^\[Private message to /.test(String(message))&&busy) {
                    const now=Date.now(); this.whisperStops??={};
                    if(now-(this.whisperStops[source]||0)>20000){ this.whisperStops[source]=now; Promise.resolve(this.agent.actions.stop()).catch(()=>{}); }
                }
                return Promise.resolve(this.agent.history?.add(source,message)).then(()=>true);
            }
            // Otherwise messages that arrive while a turn is starting wait in the inbox and are handled
            // together, in order, by the next turn - not one overlapping loop per message.
            this.inbox.push({source,message,shouldInterrupt,maxResponses,generation:this.generation});
            if(!this.inboxTurn) {
                const operation=this.inboxTurn=this.pending.then(async()=>{
                    this.inboxTurn=null;
                    const batch=this.inbox.splice(0).filter(item=>item.generation===this.generation);
                    if(!batch.length) return false;
                    return await this.conversationTurn(batch);
                });
                this.pending=operation.catch(()=>{});
            }
            return this.inboxTurn;
        }
        const generation=this.generation;
        const interrupted=()=>generation!==this.generation||shouldInterrupt();
        const operation=this.pending.then(async()=>{
            if(interrupted()) return false;
            await this.agent.history?.add(source,message);
            const supervision = message.startsWith('[Supervision event]');
            if (!supervision) {
                this.retasks = 0;
                // A reply to an earlier request must not silence the current one.
                if (this.lastSaid?.source === source) this.lastSaid = null;
            }
            if(this.agent.decisions?.enabled && !['system',this.agent.name,'ADMIN'].includes(source) && !supervision) {
                const triage=await this.agent.decisions.triage(source,message);
                if(interrupted()) return false;
                const named=message.toLowerCase().includes(String(this.agent.name).toLowerCase());
                if(!named&&triage?.addressed<=1-this.agent.decisions.config.min_probability) return false;
                if(triage?.intent==='stop'&&triage.addressed>=this.agent.decisions.config.min_probability) {
                    this.cancelTask();await this.agent.actions.stop();await this.say(source,'Stopped.');return true;
                }
            }
            try { return await this.assess(source,message,interrupted); }
            catch(error) {
                if(!interrupted()) {
                    console.warn('Brain request failed:',error.stack||error);
                    await this.say(source,responseProblem(error));
                }
                return false;
            }
        });
        this.pending=operation.catch(()=>{});
        return operation;
    }
    async conversationTurn(batch) {
        const last=batch[batch.length-1];
        const source=last.source;
        const interrupted=()=>last.generation!==this.generation||last.shouldInterrupt();
        for(const item of batch) if(!item.inHistory) await this.agent.history?.add(item.source,item.message);
        await this.agent.history?.save();
        this.retasks=0;
        // A reply to an earlier request must not silence the current one.
        if(this.lastSaid?.source===source) this.lastSaid=null;
        if(this.agent.decisions?.enabled && !['system',this.agent.name,'ADMIN'].includes(source)) {
            let addressed=false;
            for(const item of batch) {
                const triage=await this.agent.decisions.triage(item.source,item.message);
                if(interrupted()) return false;
                const named=item.message.toLowerCase().includes(String(this.agent.name).toLowerCase());
                if(named||triage?.addressed>1-this.agent.decisions.config.min_probability) addressed=true;
                if(triage?.intent==='stop'&&triage.addressed>=this.agent.decisions.config.min_probability) {
                    this.cancelTask();await this.agent.actions.stop();await this.say(item.source,'Stopped.');return true;
                }
            }
            if(!addressed) return false;
        }
        const runner=new TaskAgent(this.agent,new MessageQueue());
        runner.liveQueue=runner.messageQueue;
        this.task=runner;this.agent.taskAgent=runner;runner.source=source;
        let result;
        // Messages that reached the live queue after the loop's last step start the next turn.
        const requeue=()=>{
            runner.liveQueue=null;
            for(const item of runner.messageQueue.drain()) if(item.type==='context') {
                this.inbox.push({source:item.source,message:item.message,shouldInterrupt:item.shouldInterrupt||(()=>false),maxResponses:item.maxResponses??settings.agent_max_steps??50,generation:item.generation,inHistory:true});
            }
            if(this.inbox.length&&!this.inboxTurn) setTimeout(()=>this.handleMessage('system','(continue with the messages above)',()=>false).catch(()=>{}),0);
        };
        try {
            result=await runner.runLoop(this.agent.history.getHistory(),null,true,interrupted,
                Math.min(last.maxResponses,settings.agent_max_steps??50));
        } catch(error) {
            requeue();
            if(!interrupted()) {
                console.warn('Native conversation failed:',error.stack||error);
                await this.say(source,responseProblem(error));
            }
            return false;
        }
        requeue();
        if(!result.work_done&&result.chat_response&&!interrupted()) {
            // Answer everyone who spoke in this batch, not only the last one. Two /msg questions arriving
            // together (Banzai1943 and Teemoplanter, 20 Dec 12:38 UTC) got one /msg to the last speaker only,
            // so the owner saw no reply in Minecraft at all.
            const targets=[...new Set(batch.map(i=>i.source).filter(s=>s&&s!==this.agent.name&&!String(s).startsWith(':')))];
            for(const target of (targets.length?targets:[source])) await this.say(target,result.chat_response);
        }
        await this.agent.history.save();
        if(!interrupted()&&result.usedTool&&!result.blocked) this.continuePlan();
        return result.usedTool;
    }
    // A turn can end on a chat reply while the job in <task_plan> is not finished (e.g. after answering a side
    // question). Carry on with the plan; stop after 2 continues that did not change the plan, so a forgotten
    // plan cannot loop forever.
    continuePlan() {
        let plan='';
        try { plan=readFileSync(`./bots/${this.agent.name}/plan.md`,'utf8').trim(); } catch {}
        if(!plan||!/\[ \]|^\s*\d+\.(?!\s*\[x\])/im.test(plan)) { this.planContinues=0;this.lastPlan=null;return; }
        this.planContinues=plan===this.lastPlan?(this.planContinues||0)+1:0;
        this.lastPlan=plan;
        if(this.planContinues>=2) { console.log('[plan] not continuing: plan unchanged after 2 continues'); return; }
        const generation=this.generation;
        setTimeout(()=>{
            if(generation!==this.generation||this.task?.is_running||this.inboxTurn) return;
            this.handleMessage('system','Your <task_plan> still has unfinished steps. Continue the job now. If it is really finished or impossible, clear the plan with updatePlan and tell the owner briefly.',()=>false).catch(error=>console.warn('Plan continue failed:',error.message));
        },3000).unref?.();
    }
    async assess(source,message,interrupted=()=>false,attempt=0,steps=0) {
        const decision=await this.brain.processRequest(source,message);
        if(interrupted()||!decision) return false;
        if(decision.operations) {
            let errorText='',terminal=false;
            for(const call of decision.operations) {
                if(interrupted()) {this.brain.recordToolResult(call,'Cancelled before execution.');continue;}
                if(errorText) {this.brain.recordToolResult(call,'NOT executed: an earlier supervision tool failed. Reassess its error first.');continue;}
                let result;
                try {
                    result=await this.apply(call,source,interrupted);
                    if(['directTask','injectNote','stopTask','say','wait'].includes(call.name)) terminal=true;
                } catch(error) {result=`Error: ${error.message}`;errorText=result;}
                this.brain.recordToolResult(call,result);
            }
            await this.agent.history?.save();
            if(errorText&&!this.currentDirective&&!interrupted()) {
                if(attempt<2) return await this.assess(source,`Correct the reported supervision-tool errors or explain the blocker: ${errorText}`,interrupted,attempt+1,steps+1);
                console.warn('Brain could not proceed:',errorText);
                await this.say(source,"I couldn't work out how to do that. Could you give me a smaller next step?");
            }
            if(!errorText&&!terminal&&!interrupted()) {
                if(steps+1<(settings.agent_max_steps??50))
                    return await this.assess(source,'Continue from these supervision-tool results. Assign concrete work, answer the player, or wait if no work remains.',interrupted,attempt,steps+1);
                await this.say(source,"I'm having trouble finishing this. Could you give me a smaller next step?");
            }
            return Boolean(this.currentDirective);
        }
        if(decision.route==='rp') {await this.reply(source,message,decision,interrupted);return false;}
        if(decision.route==='task') {
            await this.reply(source,message,decision,interrupted);
            return await this.startDirective({objective:decision.task_description,briefing:decision.task_system_prompt,
                replace:decision.task_action==='cancel_and_start'},source,interrupted);
        }
        throw new Error(`Unknown Brain route: ${decision.route}`);
    }
    async apply(call,source,interrupted=()=>false) {
        const a=call.arguments||{};
        const definition=brainTools.find(t=>t.function.name===call.name);
        if(!definition) throw new Error(`Unknown Brain tool '${call.name}'`);
        validateArguments(definition,a);
        if(['addGoal','completeGoal','removeGoal'].includes(call.name)) return this.brain.applyGoalCall(call);
        if(call.name==='say') {
            if(typeof a.message!=='string') throw new Error('say requires message');
            await this.say(source,a.message,true);return 'Message delivered.';
        }
        if(call.name==='wait') return 'Waiting for relevant events.';
        if(call.name==='stopTask') {this.task.cancelTask();await this.agent.actions.stop();this.currentDirective=null;return 'Task stopped.';}
        if(call.name==='injectNote') {
            if(typeof a.note!=='string') throw new Error('injectNote requires a note');
            if(!this.activeTask&&this.lastDirective?.outcome!=='stopped'&&this.lastDirective)
                return await this.startDirective({...this.lastDirective,objective:this.lastDirective.objective,briefing:a.note},source,interrupted);
            this.queue.enqueue({source,message:a.note,type:'context'});return 'Context queued without replacing work.';
        }
        if(call.name==='directTask') return await this.startDirective(a,source,interrupted);
        throw new Error(`Unknown Brain tool '${call.name}'`);
    }
    async startDirective(args,source,interrupted=()=>false) {
        if(typeof args.objective!=='string'||!args.objective.trim()) throw new Error('directTask requires an objective');
        if(args.tools!==undefined) {
            const available=new Set(getToolDefinitions(this.agent).map(t=>t.function.name));
            if(!Array.isArray(args.tools)||args.tools.some(name=>typeof name!=='string'||!available.has(name)))
                throw new Error(`Tool grants require exact available names. Available: ${[...available].join(', ')}`);
        }
        // A correction while the same action runs is context, not a fresh task.
        if(this.activeTask&&!this.task.cancelJob&&!args.replace&&this.currentDirective&&near(this.currentDirective.objective,args.objective)) {
            this.queue.enqueue({source,message:[args.objective,args.briefing,args.constraints].filter(Boolean).join('\n'),type:'context'});
            return 'Updated the active task without restarting it.';
        }
        if(this.activeTask&&!this.currentDirective) await this.activeTask;
        if(this.activeTask) {
            if(!args.replace&&!this.task.cancelJob) {
                this.queue.enqueue({source,message:args.briefing||args.objective,type:'context'});
                return 'Task is running; context queued. Set replace=true to change objectives.';
            }
            this.task.cancelTask();await this.agent.actions.stop();await this.activeTask;this.queue.clear();
        }
        if(interrupted()) return false;
        const fingerprint=this.fingerprint();
        if(this.lastDirective&&near(this.lastDirective.objective,args.objective)&&fingerprint===this.lastFingerprint) this.retasks++;
        else this.retasks=0;
        this.lastFingerprint=fingerprint;
        if(this.retasks>=3) {
            await this.say(source,'I have paused repeated attempts without progress. I need a different approach.');
            return 'Repeated unchanged task refused. Change approach or ask the player.';
        }
        // Validate selected endpoints before handing the task off.
        this.agent.prompter.selectTaskModel?.(args.model||this.agent.prompter.model_selection?.default_task_model);
        const directive={id:randomUUID(),objective:args.objective,briefing:args.briefing||'',constraints:args.constraints||'',
            tools:args.tools,model:args.model||(this.agent.prompter.model_selection?.enabled?this.agent.prompter.model_selection.default_task_model:undefined),source,startedAt:this.now()};
        this.currentDirective=directive;this.lastCheck=this.now();
        const generation=this.generation;
        this.task.source=source;
        const active=this.task.performTask(directive.objective,[directive.briefing,directive.constraints].filter(Boolean).join('\n'),directive)
            .then(async result=>{
                if(generation!==this.generation||this.task.cancelJob||this.currentDirective?.id!==directive.id) return;
                this.lastDirective={...directive,outcome:result.work_done?'done':result.blocked?'blocked':'paused',result};
                this.currentDirective=null;this.brain.recordTaskOutcome(result);
                if(this.agent.decisions?.enabled&&result.work_done) {
                    const goals=this.brain.goals.active().filter(g=>!g.target);
                    const completed=await this.agent.decisions.checkGoals(goals,{results:this.task.lastResults,inventory:this.fingerprint()});
                    if(generation===this.generation) for(const id of completed) this.brain.goals.complete(id,this.agent.bot);
                }
                if(generation!==this.generation||this.task.cancelJob) return;
                if(!result.work_done&&result.chat_response) await this.say(source,result.chat_response);
                if(this.ready) this.wake(source,`Task ${this.lastDirective.outcome}: ${JSON.stringify(result)}\nRecent tools: ${JSON.stringify(this.task.lastResults)}`);
            }).catch(async error=>{
                if(generation!==this.generation||this.task.cancelJob) return;
                this.lastDirective={...directive,outcome:'blocked',error:error.message};this.currentDirective=null;
                console.warn('Task failed:',error.stack||error);
                await this.say(source,responseProblem(error));
                if(this.ready) this.wake(source,`Task error: ${error.message}`);
            }).finally(async()=>{
                if(this.activeTask===active) this.activeTask=null;
                await this.agent.history?.save();
            });
        this.activeTask=active;
        return 'Task assigned.';
    }
    wake(source,message) {
        if(!this.ready||!this.agent.prompter.use_brain) return;
        // Coalesce event bursts; the latest status is read when the wake actually runs.
        this.pendingWake={source,message};
        if(this.wakeTimer) return;
        this.wakeTimer=setTimeout(()=>{this.wakeTimer=null;this.flushWake().catch(error=>console.warn('Brain wake:',error.message));},250);
        this.wakeTimer.unref?.();
    }
    async flushWake() {
        const event=this.pendingWake;this.pendingWake=null;
        if(!event||!this.ready) return;
        const generation=this.generation;
        if(event.message.startsWith('Periodic status:')&&this.agent.decisions?.enabled&&this.currentDirective) {
            const status=await this.agent.decisions.taskStatus(this.currentDirective.objective,this.task.lastResults);
            if(generation!==this.generation) return;
            if(status==='continue'&&(this.gatedChecks||0)<3) {this.gatedChecks=(this.gatedChecks||0)+1;return;}
            this.gatedChecks=0;
        }
        await this.handleMessage(event.source,`[Supervision event] ${event.message}`,()=>false,1);
    }
    tick() {
        if(!this.ready||!this.agent.prompter.use_brain||!this.currentDirective) return;
        const seconds=this.agent.prompter.profile?.brain_check_in_seconds??settings.brain_check_in_seconds??60;
        if(seconds<=0||this.now()-this.lastCheck<seconds*1000) return;
        this.lastCheck=this.now();
        this.wake(this.currentDirective.source,`Periodic status: ${this.agent.actions.currentActionLabel||'awaiting Task response'}. ${this.agent.actions.progress?.message||''}`);
    }
    async reply(source,message,decision,interrupted) {
        const reply=decision.reply||await this.rp.respond(source,message,decision);
        if(reply&&!interrupted()) {await this.say(source,reply);await this.agent.history.save();}
    }
    async say(source,text,transform=false) {
        if(!text?.trim()) return;
        const generation=this.generation;
        if(this.lastSaid?.source===source&&this.lastSaid.text===text&&this.now()-this.lastSaid.at<10000) return;
        if(transform&&this.agent.prompter.profile?.use_rp_agent!==false) text=await this.rp.transform(text,source);
        if(generation!==this.generation) return;
        this.lastSaid={source,text,at:this.now()};
        try {await this.agent.history?.add(this.agent.name,text);} catch(error) {console.warn('Reply history:',error.message);}
        await this.agent.routeResponse(source,text);
    }
    fingerprint() {return JSON.stringify(this.agent.bot?.inventory?.items()?.map(i=>[i.name,i.count])||[]);}
    snapshot() {return {version:1,goals:this.brain.goals.toJSON(),notes:this.rp.playerNotes,locations:this.agent.memory_bank?.getJson?.(),
        directive:this.currentDirective,lastDirective:this.lastDirective,scope:this.scope()};}
    scope() {return `${settings.host}:${settings.port}/${settings.world_id||this.agent.bot?.worldIdentity||'unknown'}/${this.agent.bot?.game?.dimension||'unknown'}`;}
    restore(state, turns = []) {
        if (state?.version === 1) this.saved = state;
        if (this.agent.prompter.use_brain && turns.length) {
            this.brain.message_history.push(...turns, {
                role: 'system',
                content: 'The preceding conversation is from before the restart. Use it for context. Reassess any prior work against the current world and the latest request before taking action.'
            });
        }
    }
    onSpawn() {
        this.ready=true;
        if(this.saved) {
            this.brain.goals.restore(this.saved.goals);
            this.rp.playerNotes=Object.assign(Object.create(null),this.saved.notes||{});
            if(this.saved.scope===this.scope()&&this.saved.locations) this.agent.memory_bank?.loadJson?.(this.saved.locations);
            if(this.saved.scope===this.scope()&&this.saved.directive) {
                this.lastDirective={...this.saved.directive,outcome:'paused'};
                this.wake(this.saved.directive.source,`Restarted. Reassess this saved objective against fresh world state before resuming: ${this.saved.directive.objective}`);
            }
            this.saved=null;
        }
        if(!this.agent.prompter.use_brain) {
            // A restart in the middle of a turn reloads a history that ends on a tool result (or a new order),
            // not on a finished reply: carry on instead of waiting for the owner to say "continue".
            const turns=this.agent.history?.getHistory?.()||[];
            const last=turns[turns.length-1];
            let openPlan='';
            try { openPlan=readFileSync(`./bots/${this.agent.name}/plan.md`,'utf8').trim(); } catch {}
            if(last&&(last.role!=='assistant'||openPlan)) {
                const speaker=String([...turns].reverse().find(t=>t.role==='user')?.content||'').match(/^([A-Za-z0-9_]{3,16}): /)?.[1];
                if((settings.owners??['Banzai1943','John_Cover']).includes(speaker)) this.agent.last_sender=speaker;
                setTimeout(()=>{this.handleMessage('system','The bot restarted mid-task and reloaded its memory. Continue the unfinished task from the conversation history without repeating steps that are already done.',()=>false).catch(error=>console.warn('Resume after restart failed:',error.message));},3000).unref?.();
            }
        }
    }
}

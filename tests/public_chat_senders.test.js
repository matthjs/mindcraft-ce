// Public chat keeps track of who said each line: the model is told who the new lines are from (and who the
// newest one is from) and sees the bot's own earlier answers, so it answers the right player. Lines that
// arrive while a reply is being composed are answered together, once, not with a stale snapshot per line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/agent/agent.js';
import { serverProxy } from '../src/agent/mindserver_proxy.js';

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

function makeAgent(t, answers) {
    t.mock.method(serverProxy, 'getSocket', () => ({ emit() {} }));
    const agent = new Agent();
    agent.name = 'Herobrine';
    const sent = [], requests = [], hooks = {};
    agent.bot = { chat: line => sent.push(line) };
    agent.prompter = {
        handleRequest: async (_template, messages) => {
            requests.push(messages[0].content);
            if (hooks.before) await hooks.before(requests.length);
            return [answers.shift()];
        },
    };
    return { agent, sent, requests, hooks };
}

test('the model is told who said each line and sees the bot\'s own earlier reply', async t => {
    const { agent, sent, requests } = makeAgent(t, ['Hello, Alex.', 'Still here, Steve.']);
    await agent.publicChatReply('Alex', 'hi herobrine');
    await agent.publicChatReply('Steve', 'you there?');
    assert.deepEqual(sent, ['Hello, Alex.', 'Still here, Steve.']);
    assert.match(requests[0], /Alex: hi herobrine/);
    assert.match(requests[0], /The newest line is from Alex/);
    assert.match(requests[0], /New lines \(the only ones you may answer\):\nAlex: hi herobrine/);
    // The second request has the whole conversation in order, including the bot's own answer, and only
    // Steve's line as the new one to answer.
    assert.match(requests[1], /Alex: hi herobrine\nHerobrine: Hello, Alex\.\nSteve: you there\?/);
    assert.match(requests[1], /New lines \(the only ones you may answer\):\nSteve: you there\?/);
    assert.match(requests[1], /The newest line is from Steve/);
});

test('SKIP sends nothing; the skipped line stays in the log but is not offered again', async t => {
    const { agent, sent, requests } = makeAgent(t, ['SKIP', 'Hello, Alex.']);
    await agent.publicChatReply('Steve', 'lol');
    assert.deepEqual(sent, []);
    await agent.publicChatReply('Alex', 'hi herobrine');
    assert.deepEqual(sent, ['Hello, Alex.']);
    assert.match(requests[1], /Steve: lol\nAlex: hi herobrine/, 'the chat log keeps the earlier line');
    assert.match(requests[1], /New lines \(the only ones you may answer\):\nAlex: hi herobrine/);
    assert.match(requests[1], /The newest line is from Alex/);
});

test('lines arriving while a reply is being composed are answered together, once', async t => {
    const hold = deferred();
    const { agent, sent, requests, hooks } = makeAgent(t, ['Hello, Alex.', 'Hi both, Steve here.', 'third']);
    hooks.before = n => (n === 1 ? hold.promise : undefined);
    const first = agent.publicChatReply('Alex', 'hi herobrine');
    // Two more lines arrive while the first answer is still being composed.
    agent.publicChatReply('Steve', 'yo');
    agent.publicChatReply('Alex', 'you there?');
    hold.resolve();
    await first;
    assert.equal(requests.length, 2, 'one request for the burst, not one per line');
    assert.deepEqual(sent, ['Hello, Alex.', 'Hi both, Steve here.']);
    assert.match(requests[1], /New lines \(the only ones you may answer\):\nSteve: yo\nAlex: you there\?/);
    assert.match(requests[1], /The newest line is from Alex/);
});

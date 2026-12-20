// shuv1337 fork: read remote access without changing or restarting the background service.
// Read one setting at a time; `call` is the window's request id each job answers.

const service = {};

// Ceiling for `shuvcode service get remote`. Every command has one, so a hung command never
// holds the queue.
service.READ_TIMEOUT = 20;

const STOPPED = "Pairing stopped";

service.create = function () {
    return { status: "open", issued: 0, active: null, pending: [] };
};

// Starts the next pending job once none runs.
function advance(s, effects) {
    if (s.active || s.pending.length === 0) {
        return effects;
    }
    const attempt = ++s.issued;
    s.active = { attempt, call: s.pending.shift() };
    effects.push({ type: "read", attempt, timeout: service.READ_TIMEOUT });
    return effects;
}

service.step = function (state, e) {
    if (state.status === "disposed") {
        if (e.type === "requested") {
            return [{ type: "reject", call: e.call, message: STOPPED }];
        }
        return [];
    }
    if (e.type === "disposed") {
        const effects = [];
        if (state.active) {
            effects.push({ type: "reject", call: state.active.call, message: STOPPED });
        }
        for (const call of state.pending) {
            effects.push({ type: "reject", call, message: STOPPED });
        }
        for (const k of Object.keys(state)) {
            delete state[k];
        }
        state.status = "disposed";
        return effects;
    }
    if (e.type === "requested") {
        state.pending.push(e.call);
        return advance(state, []);
    }
    const active = state.active;
    if (!active || active.attempt !== e.attempt) {
        return [];
    }
    state.active = null;
    if (e.type === "failed") {
        return advance(state, [{ type: "reject", call: active.call, message: e.message }]);
    }
    state.remote = e.stdout === "true";
    return advance(state, [{ type: "resolve", call: active.call, value: state.remote }]);
};

module.exports = service;

/**
 * JavaScript that runs inside the QuickJS guest before any generated code.
 * It evaluates to a function the worker calls with the host bridge, and
 * hands back the two steps of an evaluation: `prepare` and `finish`. Neither
 * they nor the bridge are ever reachable from generated code.
 *
 * Everything that crosses the boundary is JSON text built and parsed here,
 * inside the guest and under its memory limit, so the host only ever hands
 * strings to the guest and gets strings back: no host object, prototype or
 * function is reachable from generated code.
 */
export const JAVASCRIPT_PRELUDE = String.raw`
(function (host) {
  "use strict";

  var stringify = JSON.stringify;
  var parse = JSON.parse;
  var objectKeys = Object.keys;
  var ownNames = Object.getOwnPropertyNames;
  var freeze = Object.freeze;
  var fromEntries = Object.fromEntries;
  var arrayFrom = Array.from;
  var NativeError = Error;
  var NativeMap = Map;
  var NativeSet = Set;
  var NativeNumber = Number;
  var NativeString = String;
  var isSafeInteger = Number.isSafeInteger;
  var lineOf = RegExp.prototype.exec.bind(/<input>:(\d+)/);
  // Bound now: by the time finish runs, the code may have replaced
  // Set.prototype.has or Function.prototype.call.
  var setHas = Function.prototype.call.bind(NativeSet.prototype.has);

  // What JSON has no form for: a Map crosses as an object, a Set as an array
  // and a bigint as a number when it fits. JSON itself drops functions and
  // undefined.
  function wireReplacer(key, value) {
    if (typeof value === "bigint") {
      var number = NativeNumber(value);
      return isSafeInteger(number) ? number : NativeString(value);
    }
    if (value instanceof NativeMap) return fromEntries(value);
    if (value instanceof NativeSet) return arrayFrom(value);
    return value;
  }

  function sandboxed(name, advice) {
    return function () {
      throw new NativeError(name + " is sandboxed - " + advice);
    };
  }

  var printing = "return values from your code instead of printing them";
  var sandboxedConsole = {};
  ["log", "info", "warn", "error", "debug", "trace", "table", "dir"].forEach(function (method) {
    sandboxedConsole[method] = sandboxed("console." + method, printing);
  });
  globalThis.console = freeze(sandboxedConsole);

  ["require", "fetch", "setTimeout", "setInterval", "setImmediate", "queueMicrotask"].forEach(function (name) {
    globalThis[name] = sandboxed(name, "tools are the only way out of the sandbox");
  });

  function describe(raised) {
    if (raised !== null && typeof raised === "object" && typeof raised.message === "string") {
      var name = typeof raised.name === "string" ? raised.name : "Error";
      var line = typeof raised.stack === "string" ? lineOf(raised.stack) : null;
      return name + ": " + raised.message + (line ? " (line " + line[1] + ")" : "");
    }
    if (typeof raised === "string") return raised;
    try {
      var text = stringify(raised, wireReplacer);
      if (text !== undefined) return text;
    } catch (ignored) {}
    return "thrown value of type " + typeof raised;
  }

  // JSON turns an undefined argument into null, so the request also lists
  // where they were, for the host to pass undefined there.
  function bridge(toolName, functionName) {
    return async function () {
      var values = arrayFrom(arguments);
      var missing = [];
      for (var index = 0; index < values.length; index++) {
        if (values[index] === undefined) missing[missing.length] = index;
      }
      var request = stringify({ tool: toolName, function: functionName, arguments: values, missing: missing }, wireReplacer);
      var response = parse(await host(request, toolName + "." + functionName));
      if (response.ok) return response.value;
      throw new NativeError(response.error);
    };
  }

  function failure(message) {
    return stringify({ ok: false, error: message });
  }

  var baseline;

  return {
    // Installs the tools and the variables of earlier evaluations.
    prepare: function (setupText) {
      var setup = parse(setupText);

      // An object carrying __ref stands for a host object: passed to a tool,
      // the host swaps it for the tool or agent of that name.
      objectKeys(setup.tools).forEach(function (name) {
        var tool = { __ref: name };
        setup.tools[name].forEach(function (functionName) {
          tool[functionName] = bridge(name, functionName);
        });
        globalThis[name] = freeze(tool);
      });
      setup.references.forEach(function (name) {
        if (!(name in globalThis)) globalThis[name] = freeze({ __ref: name });
      });

      baseline = new NativeSet(ownNames(globalThis));

      objectKeys(setup.bindings).forEach(function (name) {
        if (!setHas(baseline, name) && name !== "__proto__") globalThis[name] = setup.bindings[name];
      });
    },

    // Turns how the code ended into the response text: its value and the
    // globals it created, as JSON. Names the environment started with, tools
    // included, are never exported, and a value JSON cannot hold (a
    // function, a cycle) is left out. Built with operators only, since the
    // code may have replaced any method, so it cannot forge the envelope.
    finish: function (threw, value) {
      if (threw) return failure(describe(value));

      var valueText;
      try {
        valueText = stringify(value, wireReplacer);
      } catch (error) {
        return failure("the returned value is not plain data: " + describe(error));
      }

      var bindings = "";
      var names = objectKeys(globalThis);
      for (var index = 0; index < names.length; index++) {
        var name = names[index];
        if (setHas(baseline, name)) continue;
        try {
          var text = stringify(globalThis[name], wireReplacer);
          if (text !== undefined) bindings += (bindings === "" ? "" : ",") + stringify(name) + ":" + text;
        } catch (ignored) {}
      }

      return '{"ok":true' + (valueText === undefined ? "" : ',"value":' + valueText) + ',"bindings":{' + bindings + "}}";
    },
  };
})
`;

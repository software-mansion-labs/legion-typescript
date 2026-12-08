import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { defineTool, javascriptSandbox } from "../src/index.js";
import { firstSentence } from "../src/tool.js";
import { toolSource } from "../src/tool-source.js";
import { OrdersTool } from "./fixtures/orders-tool.js";

describe("description", () => {
  test("defaults to the source of the file that defines the tool", () => {
    const { text, language } = OrdersTool.describe(javascriptSandbox);

    expect(language).toBe("ts");
    expect(text).toContain("export const OrdersTool = defineTool({");
    expect(text).toContain("/** The signed-in customer's orders, newest first. */");
    expect(text).toContain(
      'async track(orderId: number): Promise<{ status: Order["status"]; eta: string }>',
    );
    expect(text).toContain("interface Order {");
    expect(text).toContain("* Throws when the order is not theirs.");
  });

  test("a hand-written description replaces the source", () => {
    const tool = defineTool({
      name: "WeatherTool",
      description:
        "WeatherTool - fetches current weather data.\n\n- `current(city)` - weather for a city.\n",
      functions: { current: (city: string) => ({ city }) },
    });
    expect(tool.describe(javascriptSandbox)).toEqual({
      text: "WeatherTool - fetches current weather data.\n\n- `current(city)` - weather for a city.",
      language: "",
    });
  });

  test("a description can depend on the sandbox", () => {
    const tool = defineTool({
      name: "LanguageTool",
      description: (sandbox) => `Call it from ${sandbox.language}.`,
      functions: { run: () => 1 },
    });
    expect(tool.describe(javascriptSandbox).text).toBe("Call it from JavaScript.");
  });
});

describe("source without the original file", () => {
  const functions = {
    /** Adds two numbers. */
    add: (first: number, second: number) => first + second,
    async fetchAll(ids: number[]) {
      return ids;
    },
  };

  test("falls back to the functions' own text when the defining file is unknown", () => {
    const { text, language } = toolSource("MathTool", functions, undefined);

    expect(language).toBe("js");
    expect(text).toMatch(/^const MathTool = \{/);
    expect(text).toContain('"add": (first, second) => first + second,');
    expect(text).toContain("async fetchAll(ids) {");
    expect(text).toMatch(/\};$/);
  });

  test("the fallback keeps a doc comment found above the function in the running file", () => {
    const compiled = [
      "const helper = 1;",
      "export const MathTool = defineTool({",
      "    functions: {",
      "        /** Adds two numbers. */",
      `        add: ${functions.add.toString()},`,
      "    },",
      "});",
    ].join("\n");
    const path = join(tmpdir(), `evoca-compiled-${process.pid}.js`);
    writeFileSync(path, compiled);

    try {
      const { text } = toolSource(
        "MathTool",
        { add: functions.add },
        { file: path, line: 2, column: 25 },
      );
      expect(text).toContain(
        '/** Adds two numbers. */\n  "add": (first, second) => first + second,',
      );
    } finally {
      rmSync(path);
    }
  });
});

describe("summary", () => {
  test("defaults to the first sentence of a hand-written description", () => {
    const tool = defineTool({
      name: "WeatherTool",
      description: "WeatherTool - fetches current\nweather data. It is slow.\n\n## Functions",
      functions: {},
    });
    expect(tool.summary).toBe("WeatherTool - fetches current weather data.");
  });

  test("falls back to the name when the description is the source", () => {
    expect(OrdersTool.summary).toBe("OrdersTool");
  });

  test("an explicit summary wins", () => {
    const tool = defineTool({
      name: "T",
      summary: "Does things.",
      description: "Other. Text.",
      functions: {},
    });
    expect(tool.summary).toBe("Does things.");
  });

  test("firstSentence cuts at the first sentence of the first paragraph", () => {
    expect(firstSentence("One. Two.")).toBe("One.");
    expect(firstSentence("Is it? Yes.")).toBe("Is it?");
    expect(firstSentence("No full stop\n\nSecond paragraph.")).toBe("No full stop");
    expect(firstSentence("   ")).toBeUndefined();
  });
});

describe("definition", () => {
  test("a name must be an identifier code can use as a global", () => {
    for (const name of ["", "my-tool", "1Tool", "has space", "class", "globalThis", "a.b"]) {
      expect(() => defineTool({ name, functions: {} }), name).toThrow(
        "must be a JavaScript identifier",
      );
    }
    expect(defineTool({ name: "$ok_1", functions: {} }).name).toBe("$ok_1");
  });

  test("a name cannot take over a built-in global the code relies on", () => {
    for (const name of ["Map", "JSON", "Promise", "console"]) {
      expect(() => defineTool({ name, functions: {} }), name).toThrow(
        `${name} is a built-in global of JavaScript`,
      );
    }
  });

  test("every function must be a function", () => {
    expect(() => defineTool({ name: "Bad", functions: { value: 42 as never } })).toThrow(
      "Bad.value must be a function",
    );
  });

  test("defaults to being served over MCP", () => {
    expect(OrdersTool.mcp).toBe(true);
    expect(defineTool({ name: "Internal", mcp: false, functions: {} }).mcp).toBe(false);
  });

  test("in data, a tool stands for itself by name", () => {
    expect(JSON.stringify({ tool: OrdersTool })).toBe('{"tool":{"__ref":"OrdersTool"}}');
  });
});

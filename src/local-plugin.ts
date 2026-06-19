type SchemaNode = {
  type: string;
  enum?: any[];
  items?: SchemaNode;
  properties?: Record<string, SchemaNode>;
  anyOf?: SchemaNode[];
  def?: {
    innerType?: SchemaNode;
  };
  parse: (value: any) => any;
  optional: () => SchemaNode;
};

function makeOptionalNode(innerType: SchemaNode): SchemaNode {
  return {
    type: "optional",
    def: { innerType },
    parse(value: any) {
      if (value === undefined) return undefined;
      return innerType.parse(value);
    },
    optional() {
      return this;
    },
  };
}

function makeSchemaNode(shape: Omit<SchemaNode, "optional">): SchemaNode {
  const node: SchemaNode = {
    ...shape,
    optional() {
      return makeOptionalNode(node);
    },
  };
  return node;
}

const schema = {
  string() {
    return makeSchemaNode({
      type: "string",
      parse(value: any) {
        if (typeof value !== "string") throw new Error("Expected string");
        return value;
      },
    });
  },
  number() {
    return makeSchemaNode({
      type: "number",
      parse(value: any) {
        if (typeof value !== "number" || Number.isNaN(value)) throw new Error("Expected number");
        return value;
      },
    });
  },
  boolean() {
    return makeSchemaNode({
      type: "boolean",
      parse(value: any) {
        if (typeof value !== "boolean") throw new Error("Expected boolean");
        return value;
      },
    });
  },
  any() {
    return makeSchemaNode({
      type: "any",
      parse(value: any) {
        return value;
      },
    });
  },
  enum(values: any[]) {
    const allowed = Array.isArray(values) ? values : [];
    return makeSchemaNode({
      type: "string",
      enum: allowed,
      parse(value: any) {
        if (!allowed.includes(value)) throw new Error(`Expected one of: ${allowed.join(", ")}`);
        return value;
      },
    });
  },
  array(items: SchemaNode) {
    return makeSchemaNode({
      type: "array",
      items,
      parse(value: any) {
        if (!Array.isArray(value)) throw new Error("Expected array");
        return value.map((entry) => items.parse(entry));
      },
    });
  },
  object(properties: Record<string, SchemaNode>) {
    const shape = properties || {};
    return makeSchemaNode({
      type: "object",
      properties: shape,
      parse(value: any) {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("Expected object");
        }
        const result: Record<string, any> = {};
        for (const [name, child] of Object.entries(shape)) {
          if (value[name] === undefined) {
            if (child?.type === "optional") continue;
            throw new Error(`Missing required field: ${name}`);
          }
          result[name] = child.parse(value[name]);
        }
        return result;
      },
    });
  },
  union(items: SchemaNode[]) {
    const variants = Array.isArray(items) ? items : [];
    return makeSchemaNode({
      type: "union",
      anyOf: variants,
      parse(value: any) {
        for (const variant of variants) {
          try {
            return variant.parse(value);
          } catch {
            // try next variant
          }
        }
        throw new Error("Value did not match any union member");
      },
    });
  },
};

export type ToolContext = {
  sessionID: string;
  messageID: string;
  agent: string;
  abort: AbortSignal;
};

export function tool<Args extends Record<string, SchemaNode>>(input: {
  description: string;
  args: Args;
  execute(args: any, context: ToolContext): Promise<any>;
}) {
  return input;
}

tool.schema = schema;

export type ToolDefinition = ReturnType<typeof tool>;

export type Plugin = (input: any) => Promise<{
  tool?: Record<string, ToolDefinition>;
}>;

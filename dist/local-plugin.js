function makeOptionalNode(innerType) {
    return {
        type: "optional",
        def: { innerType },
        parse(value) {
            if (value === undefined)
                return undefined;
            return innerType.parse(value);
        },
        optional() {
            return this;
        },
    };
}
function makeSchemaNode(shape) {
    const node = {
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
            parse(value) {
                if (typeof value !== "string")
                    throw new Error("Expected string");
                return value;
            },
        });
    },
    number() {
        return makeSchemaNode({
            type: "number",
            parse(value) {
                if (typeof value !== "number" || Number.isNaN(value))
                    throw new Error("Expected number");
                return value;
            },
        });
    },
    boolean() {
        return makeSchemaNode({
            type: "boolean",
            parse(value) {
                if (typeof value !== "boolean")
                    throw new Error("Expected boolean");
                return value;
            },
        });
    },
    any() {
        return makeSchemaNode({
            type: "any",
            parse(value) {
                return value;
            },
        });
    },
    enum(values) {
        const allowed = Array.isArray(values) ? values : [];
        return makeSchemaNode({
            type: "string",
            enum: allowed,
            parse(value) {
                if (!allowed.includes(value))
                    throw new Error(`Expected one of: ${allowed.join(", ")}`);
                return value;
            },
        });
    },
    array(items) {
        return makeSchemaNode({
            type: "array",
            items,
            parse(value) {
                if (!Array.isArray(value))
                    throw new Error("Expected array");
                return value.map((entry) => items.parse(entry));
            },
        });
    },
    object(properties) {
        const shape = properties || {};
        return makeSchemaNode({
            type: "object",
            properties: shape,
            parse(value) {
                if (!value || typeof value !== "object" || Array.isArray(value)) {
                    throw new Error("Expected object");
                }
                const result = {};
                for (const [name, child] of Object.entries(shape)) {
                    if (value[name] === undefined) {
                        if (child?.type === "optional")
                            continue;
                        throw new Error(`Missing required field: ${name}`);
                    }
                    result[name] = child.parse(value[name]);
                }
                return result;
            },
        });
    },
    union(items) {
        const variants = Array.isArray(items) ? items : [];
        return makeSchemaNode({
            type: "union",
            anyOf: variants,
            parse(value) {
                for (const variant of variants) {
                    try {
                        return variant.parse(value);
                    }
                    catch {
                        // try next variant
                    }
                }
                throw new Error("Value did not match any union member");
            },
        });
    },
};
export function tool(input) {
    return input;
}
tool.schema = schema;

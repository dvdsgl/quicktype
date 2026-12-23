import { TargetLanguage } from "../TargetLanguage";
import { TypeGraph } from "../TypeGraph";
import { ConvenienceRenderer, ForbiddenWordsInfo } from "../ConvenienceRenderer";
import {
    legalizeCharacters,
    splitIntoWords,
    isLetterOrUnderscoreOrDigit,
    isLetterOrUnderscore,
    combineWords,
    allLowerWordStyle,
    firstUpperWordStyle,
    intToHex,
    utf32ConcatMap,
    escapeNonPrintableMapper,
    isPrintable,
    isAscii
} from "../Strings";
import { Name, Namer, funPrefixNamer } from "../Naming";
import { Type, ClassType, ClassProperty, matchType, nullableFromUnion } from "../Type";
import { Sourcelike } from "../Source";
import { StringOption } from "../RendererOptions";

export default class BloodTargetLanguage extends TargetLanguage {
    private readonly _namespaceOption = new StringOption("namespace", "Generated namespace", "NAME", "quicktype");

    constructor() {
        super("Blood", ["blood"], "blood");
        this.setOptions([this._namespaceOption]);
    }

    get supportsOptionalClassProperties(): boolean {
        return true;
    }

    protected get rendererClass(): new (graph: TypeGraph, ...optionValues: any[]) => ConvenienceRenderer {
        return BloodRenderer;
    }
}

const keywords = [
    "all",
    "assert",
    "break",
    "catch",
    "const",
    "continue",
    "copy",
    "defer",
    "else",
    "enum",
    "extern",
    "fail",
    "fails",
    "false",
    "fn",
    "for",
    "fork",
    "if",
    "in",
    "is",
    "layer",
    "let",
    "loop",
    "match",
    "move",
    "mut",
    "namespace",
    "needs",
    "priv",
    "provide",
    "pub",
    "race",
    "race_ok",
    "recur",
    "requires",
    "return",
    "scope",
    "self",
    "service",
    "shareable",
    "struct",
    "test",
    "true",
    "try",
    "type",
    "view",
    "where",
    "while"
];

// Names the generated code refers to, which generated types must not shadow.
const usedNames = ["bool", "f64", "i64", "str", "std", "Copy", "Map", "Option", "Vec"];

const legalizeName = legalizeCharacters(cp => isAscii(cp) && isLetterOrUnderscoreOrDigit(cp));

function bloodStyle(original: string, isSnakeCase: boolean): string {
    const wordStyle = isSnakeCase ? allLowerWordStyle : firstUpperWordStyle;
    const combined = combineWords(
        splitIntoWords(original),
        legalizeName,
        wordStyle,
        wordStyle,
        wordStyle,
        wordStyle,
        isSnakeCase ? "_" : "",
        cp => isAscii(cp) && isLetterOrUnderscore(cp)
    );
    // `_` alone is the wildcard pattern.
    return combined === "_" ? "_underscore" : combined;
}

const snakeNamingFunction = funPrefixNamer("snake", original => bloodStyle(original, true));
const pascalNamingFunction = funPrefixNamer("pascal", original => bloodStyle(original, false));

const escapeCharacter = escapeNonPrintableMapper(isPrintable, cp => `\\u{${intToHex(cp, 4)}}`);
// `$` starts an interpolation, `$$` is a literal `$`.
const stringEscape = utf32ConcatMap(cp => (cp === 0x24 ? "$$" : escapeCharacter(cp)));

function unsupported(what: string): never {
    throw new Error(`Blood: ${what} not supported yet`);
}

class BloodRenderer extends ConvenienceRenderer {
    constructor(graph: TypeGraph, leadingComments: string[] | undefined, private readonly _namespace: string) {
        super(graph, leadingComments);
    }

    protected makeNamedTypeNamer(): Namer {
        return pascalNamingFunction;
    }

    protected namerForClassProperty(): Namer | null {
        return snakeNamingFunction;
    }

    protected makeUnionMemberNamer(): Namer | null {
        return pascalNamingFunction;
    }

    protected makeEnumCaseNamer(): Namer | null {
        return pascalNamingFunction;
    }

    protected forbiddenNamesForGlobalNamespace(): string[] {
        return [...keywords, ...usedNames];
    }

    protected forbiddenForClassProperties(_c: ClassType, _className: Name): ForbiddenWordsInfo {
        return { names: [], includeGlobalForbidden: true };
    }

    protected topLevelNameStyle(rawName: string): string {
        return bloodStyle(rawName, false);
    }

    protected isImplicitCycleBreaker(t: Type): boolean {
        return t.kind === "array" || t.kind === "map";
    }

    private bloodType(t: Type): Sourcelike {
        if (this.isCycleBreakerType(t)) {
            return unsupported("types that contain themselves other than through an array or map are");
        }
        return matchType<Sourcelike>(
            t,
            _anyType => unsupported("values of unknown type are"),
            _nullType => unsupported("values that are always null are"),
            _boolType => "bool",
            _integerType => "i64",
            _doubleType => "f64",
            _stringType => "str",
            arrayType => ["Vec<", this.bloodType(arrayType.items), ">"],
            classType => this.nameForNamedType(classType),
            mapType => ["Map<str, ", this.bloodType(mapType.values), ">"],
            // FIXME: How std.Json encodes enums isn't documented, so keep the string.
            _enumType => "str",
            unionType => {
                const nullable = nullableFromUnion(unionType);
                if (nullable === null) return unsupported("unions are");
                return ["Option<", this.bloodType(nullable), ">"];
            }
        );
    }

    private emitDescription(description: string[] | undefined): void {
        if (description === undefined) return;
        for (const line of description) {
            this.emitLine("/// ", line);
        }
    }

    private emitProperty(c: ClassType, name: Name, jsonName: string, p: ClassProperty): void {
        this.emitDescription(this.descriptionForClassProperty(c, jsonName));

        const args: string[] = [];
        if (this.sourcelikeToString(name) !== jsonName) {
            args.push(`rename: "${stringEscape(jsonName)}"`);
        }
        if (p.isOptional) {
            args.push("omit_empty: true");
        }
        if (args.length > 0) {
            this.emitLine("@std.Json(", args.join(", "), ")");
        }

        const type = this.bloodType(p.type);
        const needsOption = p.isOptional && !p.type.isNullable;
        this.emitLine(name, ": ", needsOption ? ["Option<", type, ">"] : type, ",");
    }

    private emitStruct = (c: ClassType, className: Name): void => {
        this.emitDescription(this.descriptionForType(c));
        this.emitLine("@derive(std.Json)");
        this.emitLine("pub struct ", className, " {");
        this.indent(() =>
            this.forEachClassProperty(c, "none", (name, jsonName, p) => this.emitProperty(c, name, jsonName, p))
        );
        this.emitLine("}");
    };

    private emitTopLevelAlias = (t: Type, name: Name): void => {
        this.emitLine("pub type ", name, " = ", this.bloodType(t));
    };

    protected emitSourceStructure(): void {
        // The CLI passes an empty list when there are no comments.
        if (this.leadingComments !== undefined && this.leadingComments.length > 0) {
            this.emitCommentLines(this.leadingComments);
        } else {
            this.emitLine("// To parse and serialize this data:");
            this.forEachTopLevel("none", (_t, name) => {
                this.emitLine("//");
                this.emitLine("//     let value = std.json.decode<", name, ">(text)?");
                this.emitLine("//     let text = std.json.encode(value)");
            });
        }
        this.emitLine();
        this.emitLine("namespace ", this._namespace);

        this.forEachTopLevel(
            "leading",
            this.emitTopLevelAlias,
            t => this.namedTypeToNameForTopLevel(t) === undefined
        );
        this.forEachClass("leading-and-interposing", this.emitStruct);
    }
}

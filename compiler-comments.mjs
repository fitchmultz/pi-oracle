import { definePlugin } from "@oxlint/plugins";

const JS_FILE = /\.[cm]?jsx?$/u;
// TypeScript's pragma boundary is ASCII. Unicode folding would treat K as a letter.
const NO_CHECK = /^\/?[^\S\r\n\u2028\u2029]*@ts-nocheck(?![a-z-])/i;
const NEGATIVE_TEST = /\.(?:test|spec)-d\.(?:tsx?|mts|cts)$/u;
const NATIVE_TS_NOCHECK = /^[^\S\r\n\u2028\u2029\ufeff]*@ts-nocheck/u;
const LINE_SUPPRESSION = /^(\/*[^\S\r\n\u2028\u2029]*)(@ts-(?:ignore|expect-error).*)/u;
const BLOCK_SUPPRESSION =
  /((?:^|[\r\n\u2028\u2029][^\S\r\n\u2028\u2029]*)[/*]*[^\S\r\n\u2028\u2029]*)(@ts-(?:ignore|expect-error).*)$/u;
const NO_CHECK_MESSAGE = "TypeScript @ts-nocheck comments are prohibited.";
const JS_MESSAGE =
  "TypeScript @ts-ignore and @ts-expect-error comments are prohibited in JavaScript files.";
const HIDDEN_MESSAGE = "Compiler directive hidden from the native TypeScript comment check.";

/** @param {import("@oxlint/plugins").Comment} comment */
function suppression(comment) {
  if (comment.type === "Line") {
    return LINE_SUPPRESSION.exec(comment.value);
  }
  if (comment.type === "Block") {
    return BLOCK_SUPPRESSION.exec(comment.value);
  }
  return null;
}

/** @param {string} filename @param {RegExpExecArray} match */
function hiddenSuppression(filename, match) {
  const [, prefix = "", directive = ""] = match;
  if (!/[\ufeff\r\u2028\u2029]/u.test(prefix)) {
    return false;
  }
  // Mirror the native override for described negative tests.
  const description = /^@ts-expect-error(.*)$/u.exec(directive)?.[1]?.trim();
  return !NEGATIVE_TEST.test(filename) || (description?.length ?? 0) < 10;
}

/** @param {import("@oxlint/plugins").Context} context */
function checkSelfDisable(context) {
  const { directives } = context.sourceCode.getDisableDirectives();
  for (const directive of directives) {
    const rules = directive.value.split(/[,\s]+/u).filter(Boolean);
    if (
      rules.length === 0 ||
      rules.some((rule) => rule === "ban-ts-comment" || rule.endsWith("/ban-ts-comment"))
    ) {
      throw new Error(`Disabling ${context.id} is prohibited in ${context.filename}.`);
    }
  }
}

/** @param {import("@oxlint/plugins").Context} context */
function checkComments(context) {
  const { sourceCode } = context;
  const isJs = JS_FILE.test(context.filename);
  const firstStatement = sourceCode.ast.body[0];
  for (const comment of sourceCode.getAllComments()) {
    const match = suppression(comment);
    if (
      comment.type === "Line" &&
      (!firstStatement || comment.range[0] < firstStatement.range[0]) &&
      NO_CHECK.test(comment.value) &&
      (isJs || !NATIVE_TS_NOCHECK.test(comment.value))
    ) {
      context.report({ node: comment, message: NO_CHECK_MESSAGE });
    } else if (isJs && match) {
      context.report({ node: comment, message: JS_MESSAGE });
    } else if (match && hiddenSuppression(context.filename, match)) {
      context.report({ node: comment, message: HIDDEN_MESSAGE });
    }
  }
}

export default definePlugin({
  meta: { name: "compiler-comments" },
  rules: {
    "ban-ts-comment": {
      meta: {
        type: "problem",
        docs: {
          description: "Reject compiler comments missed by native typescript/ban-ts-comment.",
        },
      },
      create(context) {
        return {
          Program() {
            checkSelfDisable(context);
            checkComments(context);
          },
        };
      },
    },
  },
});

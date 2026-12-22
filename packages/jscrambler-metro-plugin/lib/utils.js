const fs = require('fs');
const readline = require('readline');
const {Command} = require('commander');
const {Readable} = require('stream');
const { sep } = require('path');
const metroSourceMap = require('metro-source-map');
const sourceMap = require('source-map');
const {
  JSCRAMBLER_EXTS,
  JSCRAMBLER_END_ANNOTATION,
  JSCRAMBLER_BEG_ANNOTATION,
  JSCRAMBLER_SELF_DEFENDING,
  JSCRAMBLER_ANTI_TAMPERING,
  JSCRAMBLER_HERMES_INCOMPATIBILITIES,
  JSCRAMBLER_HERMES_ADD_SHOW_SOURCE_DIRECTIVE,
  JSCRAMBLER_ANTI_TAMPERING_MODE_SKL,
  JSCRAMBLER_ANTI_TAMPERING_MODE_RCK,
  JSCRAMBLER_TOLERATE_BENIGN_POISONING,
  JSCRAMBLER_GLOBAL_VARIABLE_INDIRECTION,
  BUNDLE_OUTPUT_CLI_ARG,
  BUNDLE_SOURCEMAP_OUTPUT_CLI_ARG,
  BUNDLE_DEV_CLI_ARG,
  BUNDLE_EAGER_CLI_ARG,
  HERMES_SHOW_SOURCE_DIRECTIVE,
  VEGA_BUNDLE_CMDS,
  EXPO_BUNDLE_CMDS,
  BUNDLE_CMDS
} = require('./constants');

/**
 * Only known Metro bundle CLI subcommands trigger obfuscation (see BUNDLE_CMDS).
 * Development bundles will be ignored (--dev true). Use JSCRAMBLER_METRO_DEV to override this behaviour.
 * @returns {string} skip reason. If falsy value dont skip obfuscation
 */
function skipObfuscation(config) {
  if (
    typeof config === 'object' &&
    config !== null &&
    config.enable === false
  ) {
    return 'Explicitly Disabled';
  }

  let isBundleCmd = false;
  const command = new Command();
  BUNDLE_CMDS.forEach(bundleCmd => {
    command
      .command(bundleCmd)
      .allowUnknownOption()
      .action(() => (isBundleCmd = true));
  });
  command
    .option(`${BUNDLE_DEV_CLI_ARG} <boolean>`)
    .option(BUNDLE_EAGER_CLI_ARG)
    .parse(process.argv);
  if (!isBundleCmd) {
    return 'Not a *bundle* command';
  }
  if (command.eager) {
    return 'warning: Jscrambler Obfuscation SKIPPED [Eager export:embed]';
  }
  if (command.dev === 'true') {
    return (
      process.env.JSCRAMBLER_METRO_DEV !== 'true' &&
      'Development mode. Override with JSCRAMBLER_METRO_DEV=true environment variable'
    );
  }
  return null;
}

/**
 * Get bundle path based CLI arguments
 * Only for some android/iOS builds, VegaOS
 * does not reach this logic.
 * @returns {{bundlePath: string, bundleSourceMapPath: string}}
 * @throws {Error} when bundle output was not found
 */
function getBundlePath() {
  const command = new Command();
  command
    .option(`${BUNDLE_OUTPUT_CLI_ARG} <string>`)
    .option(`${BUNDLE_SOURCEMAP_OUTPUT_CLI_ARG} <string>`)
    .parse(process.argv);
  if (command.bundleOutput) {
    return {
      bundlePath: command.bundleOutput,
      bundleSourceMapPath: command.sourcemapOutput
    };
  }
  console.error('Bundle output path not found.');
  return process.exit(-1);
}

/**
 * Check if contains {VEGA_BUNDLE_CMDS} commands.
 */
function isVegaBuild() {
  return VEGA_BUNDLE_CMDS.some((cmd) => process.argv.includes(cmd));
}

/**
 * Check if contains {EXPO_BUNDLE_CMDS} commands.
 */
function isExpoBuild() {
  return EXPO_BUNDLE_CMDS.some((cmd) => process.argv.includes(cmd));
}

/**
 * Extract the lines of code for a given string.
 * @param {string} inputStr
 * @returns {Promise<[{lineStart: number, columnStart: number, lineEnd: number}]>}
 */
function extractLocs(inputStr) {
  let locs = [];
  let lines = 0;
  return new Promise((res, rej) =>
    readline.createInterface({
      input: new Readable({
        read() {
          this.push(this.sent ? null : inputStr);
          this.sent = true;
        }
      }),
      crlfDelay: Infinity,
      terminal: false,
      historySize: 0
    })
      .on('line', line => {
        lines++;
        const startTagIndex = line.indexOf(JSCRAMBLER_BEG_ANNOTATION);
        if (startTagIndex !== -1) {
          const columnStart = line.includes(
            `${JSCRAMBLER_BEG_ANNOTATION}${HERMES_SHOW_SOURCE_DIRECTIVE}`,
          )
            ? HERMES_SHOW_SOURCE_DIRECTIVE.length + startTagIndex
            : startTagIndex;
          // occurs with Anti-tampering SKL mode
          const startAtFirstColumn = line.includes(
            `${JSCRAMBLER_BEG_ANNOTATION}\n`,
          );

          locs.push({
            lineStart: lines,
            columnStart,
            startAtFirstColumn,
          });
        }

        if (line.indexOf(JSCRAMBLER_END_ANNOTATION) !== -1) {
          locs[locs.length - 1].lineEnd = lines;
        }
      })
      .on('close', () => res(locs))
      .on('error', rej)
  )
}

/**
 * Strip all Jscrambler tags from code
 * @param {string} code
 * @returns {string}
 */
function stripJscramblerTags(code) {
  return code.replace(new RegExp(JSCRAMBLER_BEG_ANNOTATION, 'g'), '')
    .replace(new RegExp(JSCRAMBLER_END_ANNOTATION, 'g'), '')
}

/**
 * When next character is a new line (\n or \r\n),
 * we should increment startIndex to avoid user code starting with a new line.
 * @param {string} startIndex
 * @param {string} code
 * @returns {number}
 * @example
 *    __d(function(g,r,i,a,m,e,d){(detect new line here and start below)
 *      // user code
 *      ...
 *    }
 */
function shiftStartIndexOnNewLine(startIndex, code) {
  switch (code[startIndex + 1]) {
    case '\r':
      startIndex++;
      return shiftStartIndexOnNewLine(startIndex, code);
    case '\n':
      startIndex++;
      break;
  }
  return startIndex;
}

/**
 * Wrap code with Jscrambler TAGS {JSCRAMBLER_BEG_ANNOTATION and JSCRAMBLER_END_ANNOTATION}
 * @param {string} code
 */
function wrapCodeWithTags(code) {
  if (code.includes(JSCRAMBLER_BEG_ANNOTATION)) {
    return code;
  }
  let startIndex = code.indexOf('{');
  const endIndex = code.lastIndexOf('}');
  startIndex = shiftStartIndexOnNewLine(startIndex, code);
  const init = code.substring(0, startIndex + 1);
  const clientCode = code.substring(startIndex + 1, endIndex);
  const end = code.substr(endIndex, code.length);
  const codeWithTags = init + JSCRAMBLER_BEG_ANNOTATION + clientCode + JSCRAMBLER_END_ANNOTATION + end;

  return codeWithTags;
}

/**
 * Use 'metro-source-map' to build a standard source-map from raw mappings
 * @param {{code: string, map: Array.<Array<number>>}} output
 * @param {string} modulePath
 * @param {string} source
 * @returns {string}
 */
function buildModuleSourceMap(output, modulePath, source) {
  return metroSourceMap
    .fromRawMappings([
      {
        ...output,
        source,
        path: modulePath
      }
    ])
    .toString(modulePath);
}

/**
 * Call `callback` for each mapping of a Metro source map, in generated order.
 *
 * How Metro stores names: since Metro 0.86, the source map is indexed. It has one section for
 * each module. Each section has its own `names` list, which starts at index 0. A mapping stores
 * the index of its name in that list, not the name itself.
 *
 * previously this caused a bug in source-map 0.6.1: when its indexed consumer reads a section, it checks
 * `if (mapping.name)`. Index 0 is falsy, so the first name of each section becomes `null`.
 * The build succeeds, but these names are missing from the final source map.
 *
 * The fix was reading each section with its own (flat) consumer, which handles index 0 correctly.
 *
 * @param {object} metroMap parsed Metro source map (flat or indexed)
 * @param {function(object): void} callback receives the same mapping object as SourceMapConsumer#eachMapping
 */
function eachMetroMapping(metroMap, callback) {
  const sections = metroMap.sections || [
    { offset: { line: 0, column: 0 }, map: metroMap },
  ];
  sections.forEach(({ offset, map }) => {
    new sourceMap.SourceMapConsumer(map).eachMapping((mapping) => {
      callback({
        ...mapping,
        generatedLine: mapping.generatedLine + offset.line,
        // the column offset applies only to the first line of the section
        generatedColumn:
          mapping.generatedColumn +
          (mapping.generatedLine === 1 ? offset.column : 0),
      });
    });
  });
}

/**
 * @param {string} path
 * @param {string} projectRoot
 * @returns {string} undefined if path is empty or invalid
 *
 * @example
 *    <project_root>/react-native0.59-grocery-list/App/index.js -> App/index.js
 *    <project_root>/react-native0.59-grocery-list/App/index.ts -> App/index.js
 */
function buildNormalizePath(path, projectRoot) {
  if (typeof path !== 'string' || path.trim().length === 0) {
    return;
  }
  const relativePath = path.replace(projectRoot, '');
  let relativePathWithLeadingSlash = relativePath.replace(JSCRAMBLER_EXTS, '.js');
  if (relativePathWithLeadingSlash.startsWith(sep)) {
    relativePathWithLeadingSlash = relativePathWithLeadingSlash.substring(1 /* remove leading separator */);
  }
  return relativePathWithLeadingSlash.replace(/\\/g, '/'); // replace win32 separator by linux one
}

function getCodeBody(code) {
  const bodyBegIndex = code.indexOf("{");
  const bodyEndIndex = code.lastIndexOf("}");
  // +1 to include last '}'
  return code.substring(bodyBegIndex, bodyEndIndex + 1);
}

function stripEntryPointTags(metroBundle, entryPointMinified) {
  const entryPointBody = getCodeBody(entryPointMinified);
  const entryPointBodyWithTags = wrapCodeWithTags(entryPointBody);
  const metroChunksByEntrypoint = metroBundle.split(entryPointBodyWithTags);
  // restore entrypoint original code
  metroChunksByEntrypoint.splice(1, 0, entryPointBody);
  return metroChunksByEntrypoint.join('');
}

/**
 * Check if some file is readable
 * @param {string} path filename path to be tested
 * @returns {Promise<boolean>} true if readable, otherwise false
 */
const isFileReadable = (path) => new Promise((resolve) => {
  fs.access(path, fs.constants.F_OK | fs.constants.R_OK, error => resolve(!error))
})

const addBundleArgsToExcludeList = (chunk, excludeList) => {
  const regex = /\(([0-9a-zA-Z_,$ ]+)\)[ ]?{$/gm;
  const m = regex.exec(chunk);
  if (Array.isArray(m) && m.length > 1) {
    for (const arg of m[m.length - 1].split(",")) {
      if (!excludeList.includes(arg.trim())) {
        excludeList.push(arg.trim());
      }
    }
    return;
  }

  console.error(`Unable to add global variables to the exclude list.`);
  process.exit(1);
};

function handleExcludeList(config, {supportsExcludeList, excludeList}) {
  if (supportsExcludeList) {
    config.excludeList = excludeList;
  } else {
    // add excludeList to gvi in case the api does not support global excludeList
    if (Array.isArray(config.params)) {
      const gvi = config.params.find(
        (param) => param.name === JSCRAMBLER_GLOBAL_VARIABLE_INDIRECTION
      );
      if (gvi) {
        gvi.options = gvi.options || {};
        const mixedList = [
          ...new Set(excludeList.concat(gvi.options.excludeList || [])),
        ];
        gvi.options.excludeList = mixedList;
      }
    }
  }
}

function injectTolerateBegninPoisoning(config) {
  if (Array.isArray(config.params)) {
    const sd = config.params.find(
      (param) => param.name === JSCRAMBLER_SELF_DEFENDING
    );
    if (sd) {
      sd.options = sd.options || {};
      sd.options.options = sd.options.options || [];
      if (
        Array.isArray(sd.options.options) &&
        !sd.options.options.includes(JSCRAMBLER_TOLERATE_BENIGN_POISONING)
      ) {
        console.log(`info Jscrambler Tolerate benign poisoning option was automatically added to Self-Defending.`);
        sd.options.options.push(JSCRAMBLER_TOLERATE_BENIGN_POISONING)
      }
    }
  }
}

/**
 * @param {object} config
 * @param {string} processedMetroBundle
 * @returns {boolean} if true the code must start in the first column
 */
function handleAntiTampering(config, processedMetroBundle) {
  let requireStartAtFirstColumn = false
  if (Array.isArray(config.params)) {
    const antiTampering = config.params.find(
      (param) => param.name === JSCRAMBLER_ANTI_TAMPERING
    );
    if (antiTampering) {
      antiTampering.options = antiTampering.options || {};
      antiTampering.options.mode = antiTampering.options.mode || [JSCRAMBLER_ANTI_TAMPERING_MODE_RCK, JSCRAMBLER_ANTI_TAMPERING_MODE_SKL];
      if (config.enabledHermes) {
        if (
          Array.isArray(antiTampering.options.mode) &&
          antiTampering.options.mode.includes(JSCRAMBLER_ANTI_TAMPERING_MODE_SKL)
        ) {
          console.log(`info Jscrambler Anti-Tampering Mode SKL can not be used in hermes engine. RCK mode was SET.`);
          antiTampering.options.mode = [JSCRAMBLER_ANTI_TAMPERING_MODE_RCK];
        }
      }

      if (antiTampering.options.mode.includes(JSCRAMBLER_ANTI_TAMPERING_MODE_SKL)) {
        const singleLineModule = processedMetroBundle.match(RegExp(`\n\\S+${JSCRAMBLER_BEG_ANNOTATION}`, 'm'));
        if (singleLineModule !== null) {
          requireStartAtFirstColumn = true;
        }
      }
    }
  }
  return requireStartAtFirstColumn;
}

/**
 * @param {object} config
 * @param {boolean} [isCodeHardeningThresholdSupported]
 * @returns {boolean} if true 'show source' directive is added
 */
function addHermesShowSourceDirective(
  config,
  isCodeHardeningThresholdSupported,
) {
  if (!config.enabledHermes) {
    return false;
  }

  // when not supported, means that the engine is using the newer
  // version of code hardening, so show source directive is mandatory
  if (!isCodeHardeningThresholdSupported) {
    return true;
  }

  for (const slugName of JSCRAMBLER_HERMES_ADD_SHOW_SOURCE_DIRECTIVE) {
    if (Array.isArray(config.params)) {
      const showSource = config.params.find((param) => param.name === slugName);
      if (showSource) {
        return true;
      }
    }
  }

  return false;
}

/**
 * @param config
 * @param isCodeHardeningThresholdSupported
 * @exception {Error} If an incompatible transformation was selected
 */
function handleHermesIncompatibilities(
  config,
  isCodeHardeningThresholdSupported,
) {
  if (!config.enabledHermes) {
    return;
  }

  if (isCodeHardeningThresholdSupported) {
    if (config.codeHardeningThreshold === undefined) {
      console.log(`info Jscrambler Code Hardening ignored, as it is incompatible with hermes engine.`);
    }
    config.codeHardeningThreshold = 999999999;
  }

  for (const {
    slugName,
    errorMessage,
  } of JSCRAMBLER_HERMES_INCOMPATIBILITIES) {
    if (Array.isArray(config.params)) {
      const usingIncompatible = config.params.find(
        (param) => param.name === slugName,
      );
      if (usingIncompatible) {
        throw new Error(errorMessage);
      }
    }
  }
}

/**
 * Resolve Metro's bundle output module for expo and VegaOS.
 * @param {string} projectRoot
 * @returns {object}
 */
function resolveMetroOutputBundle(projectRoot) {
  const moduleCandidates = [
    "@expo/metro/metro/shared/output/bundle", // expo
    "metro/src/shared/output/bundle", // pre react native 0.83
    "metro/private/shared/output/bundle" // TODO: Check this path for react native 0.83+
  ];

  for (const moduleId of moduleCandidates) {
    try {
      return require(
        require.resolve(moduleId, {
          paths: [projectRoot],
        }),
      );
    } catch (_) {
      /* empty */
    }
  }
}

module.exports = {
  buildModuleSourceMap,
  buildNormalizePath,
  eachMetroMapping,
  extractLocs,
  getBundlePath,
  isFileReadable,
  skipObfuscation,
  stripEntryPointTags,
  stripJscramblerTags,
  addBundleArgsToExcludeList,
  handleExcludeList,
  injectTolerateBegninPoisoning,
  handleAntiTampering,
  addHermesShowSourceDirective,
  handleHermesIncompatibilities,
  isVegaBuild,
  wrapCodeWithTags,
  isExpoBuild,
  resolveMetroOutputBundle
};

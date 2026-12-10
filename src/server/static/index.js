var __commonJS = (cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports);

// node_modules/sdp-transform/lib/grammar.js
var require_grammar = __commonJS(function(exports, module) {
  var grammar = module.exports = {
    v: [{
      name: "version",
      reg: /^(\d*)$/
    }],
    o: [{
      name: "origin",
      reg: /^(\S*) (\d*) (\d*) (\S*) IP(\d) (\S*)/,
      names: ["username", "sessionId", "sessionVersion", "netType", "ipVer", "address"],
      format: "%s %s %d %s IP%d %s"
    }],
    s: [{ name: "name" }],
    i: [{ name: "description" }],
    u: [{ name: "uri" }],
    e: [{ name: "email" }],
    p: [{ name: "phone" }],
    z: [{ name: "timezones" }],
    r: [{ name: "repeats" }],
    t: [{
      name: "timing",
      reg: /^(\d*) (\d*)/,
      names: ["start", "stop"],
      format: "%d %d"
    }],
    c: [{
      name: "connection",
      reg: /^IN IP(\d) (\S*)/,
      names: ["version", "ip"],
      format: "IN IP%d %s"
    }],
    b: [{
      push: "bandwidth",
      reg: /^(TIAS|AS|CT|RR|RS):(\d*)/,
      names: ["type", "limit"],
      format: "%s:%s"
    }],
    m: [{
      reg: /^(\w*) (\d*) ([\w/]*)(?: (.*))?/,
      names: ["type", "port", "protocol", "payloads"],
      format: "%s %d %s %s"
    }],
    a: [
      {
        push: "rtp",
        reg: /^rtpmap:(\d*) ([\w\-.]*)(?:\s*\/(\d*)(?:\s*\/(\S*))?)?/,
        names: ["payload", "codec", "rate", "encoding"],
        format: function(o) {
          return o.encoding ? "rtpmap:%d %s/%s/%s" : o.rate ? "rtpmap:%d %s/%s" : "rtpmap:%d %s";
        }
      },
      {
        push: "fmtp",
        reg: /^fmtp:(\d*) ([\S| ]*)/,
        names: ["payload", "config"],
        format: "fmtp:%d %s"
      },
      {
        name: "control",
        reg: /^control:(.*)/,
        format: "control:%s"
      },
      {
        name: "rtcp",
        reg: /^rtcp:(\d*)(?: (\S*) IP(\d) (\S*))?/,
        names: ["port", "netType", "ipVer", "address"],
        format: function(o) {
          return o.address != null ? "rtcp:%d %s IP%d %s" : "rtcp:%d";
        }
      },
      {
        push: "rtcpFbTrrInt",
        reg: /^rtcp-fb:(\*|\d*) trr-int (\d*)/,
        names: ["payload", "value"],
        format: "rtcp-fb:%s trr-int %d"
      },
      {
        push: "rtcpFb",
        reg: /^rtcp-fb:(\*|\d*) ([\w-_]*)(?: ([\w-_]*))?/,
        names: ["payload", "type", "subtype"],
        format: function(o) {
          return o.subtype != null ? "rtcp-fb:%s %s %s" : "rtcp-fb:%s %s";
        }
      },
      {
        push: "ext",
        reg: /^extmap:(\d+)(?:\/(\w+))?(?: (urn:ietf:params:rtp-hdrext:encrypt))? (\S*)(?: (\S*))?/,
        names: ["value", "direction", "encrypt-uri", "uri", "config"],
        format: function(o) {
          return "extmap:%d" + (o.direction ? "/%s" : "%v") + (o["encrypt-uri"] ? " %s" : "%v") + " %s" + (o.config ? " %s" : "");
        }
      },
      {
        name: "extmapAllowMixed",
        reg: /^(extmap-allow-mixed)/
      },
      {
        push: "crypto",
        reg: /^crypto:(\d*) ([\w_]*) (\S*)(?: (\S*))?/,
        names: ["id", "suite", "config", "sessionConfig"],
        format: function(o) {
          return o.sessionConfig != null ? "crypto:%d %s %s %s" : "crypto:%d %s %s";
        }
      },
      {
        name: "setup",
        reg: /^setup:(\w*)/,
        format: "setup:%s"
      },
      {
        name: "connectionType",
        reg: /^connection:(new|existing)/,
        format: "connection:%s"
      },
      {
        name: "mid",
        reg: /^mid:([^\s]*)/,
        format: "mid:%s"
      },
      {
        push: "msid",
        reg: /^msid:([\w-]+)(?: ([\w-]+))?/,
        names: ["id", "appdata"],
        format: "msid:%s %s"
      },
      {
        name: "ptime",
        reg: /^ptime:(\d*(?:\.\d*)*)/,
        format: "ptime:%d"
      },
      {
        name: "maxptime",
        reg: /^maxptime:(\d*(?:\.\d*)*)/,
        format: "maxptime:%d"
      },
      {
        name: "direction",
        reg: /^(sendrecv|recvonly|sendonly|inactive)/
      },
      {
        name: "icelite",
        reg: /^(ice-lite)/
      },
      {
        name: "iceUfrag",
        reg: /^ice-ufrag:(\S*)/,
        format: "ice-ufrag:%s"
      },
      {
        name: "icePwd",
        reg: /^ice-pwd:(\S*)/,
        format: "ice-pwd:%s"
      },
      {
        name: "fingerprint",
        reg: /^fingerprint:(\S*) (\S*)/,
        names: ["type", "hash"],
        format: "fingerprint:%s %s"
      },
      {
        push: "candidates",
        reg: /^candidate:(\S*) (\d*) (\S*) (\d*) (\S*) (\d*) typ (\S*)(?: raddr (\S*) rport (\d*))?(?: tcptype (\S*))?(?: generation (\d*))?(?: network-id (\d*))?(?: network-cost (\d*))?/,
        names: ["foundation", "component", "transport", "priority", "ip", "port", "type", "raddr", "rport", "tcptype", "generation", "network-id", "network-cost"],
        format: function(o) {
          var str = "candidate:%s %d %s %d %s %d typ %s";
          str += o.raddr != null ? " raddr %s rport %d" : "%v%v";
          str += o.tcptype != null ? " tcptype %s" : "%v";
          if (o.generation != null) {
            str += " generation %d";
          }
          str += o["network-id"] != null ? " network-id %d" : "%v";
          str += o["network-cost"] != null ? " network-cost %d" : "%v";
          return str;
        }
      },
      {
        name: "endOfCandidates",
        reg: /^(end-of-candidates)/
      },
      {
        name: "remoteCandidates",
        reg: /^remote-candidates:(.*)/,
        format: "remote-candidates:%s"
      },
      {
        name: "iceOptions",
        reg: /^ice-options:(\S*)/,
        format: "ice-options:%s"
      },
      {
        push: "ssrcs",
        reg: /^ssrc:(\d*) ([\w_-]*)(?::(.*))?/,
        names: ["id", "attribute", "value"],
        format: function(o) {
          var str = "ssrc:%d";
          if (o.attribute != null) {
            str += " %s";
            if (o.value != null) {
              str += ":%s";
            }
          }
          return str;
        }
      },
      {
        push: "ssrcGroups",
        reg: /^ssrc-group:([\x21\x23\x24\x25\x26\x27\x2A\x2B\x2D\x2E\w]*) (.*)/,
        names: ["semantics", "ssrcs"],
        format: "ssrc-group:%s %s"
      },
      {
        name: "msidSemantic",
        reg: /^msid-semantic:\s?(\w*) (\S*)/,
        names: ["semantic", "token"],
        format: "msid-semantic: %s %s"
      },
      {
        push: "groups",
        reg: /^group:(\w*) (.*)/,
        names: ["type", "mids"],
        format: "group:%s %s"
      },
      {
        name: "rtcpMux",
        reg: /^(rtcp-mux)/
      },
      {
        name: "rtcpRsize",
        reg: /^(rtcp-rsize)/
      },
      {
        name: "sctpmap",
        reg: /^sctpmap:([\w_/]*) (\S*)(?: (\S*))?/,
        names: ["sctpmapNumber", "app", "maxMessageSize"],
        format: function(o) {
          return o.maxMessageSize != null ? "sctpmap:%s %s %s" : "sctpmap:%s %s";
        }
      },
      {
        name: "xGoogleFlag",
        reg: /^x-google-flag:([^\s]*)/,
        format: "x-google-flag:%s"
      },
      {
        push: "rids",
        reg: /^rid:([\d\w]+) (\w+)(?: ([\S| ]*))?/,
        names: ["id", "direction", "params"],
        format: function(o) {
          return o.params ? "rid:%s %s %s" : "rid:%s %s";
        }
      },
      {
        push: "imageattrs",
        reg: new RegExp("^imageattr:(\\d+|\\*)" + "[\\s\\t]+(send|recv)[\\s\\t]+(\\*|\\[\\S+\\](?:[\\s\\t]+\\[\\S+\\])*)" + "(?:[\\s\\t]+(recv|send)[\\s\\t]+(\\*|\\[\\S+\\](?:[\\s\\t]+\\[\\S+\\])*))?"),
        names: ["pt", "dir1", "attrs1", "dir2", "attrs2"],
        format: function(o) {
          return "imageattr:%s %s %s" + (o.dir2 ? " %s %s" : "");
        }
      },
      {
        name: "simulcast",
        reg: new RegExp("^simulcast:" + "(send|recv) ([a-zA-Z0-9\\-_~;,]+)" + "(?:\\s?(send|recv) ([a-zA-Z0-9\\-_~;,]+))?" + "$"),
        names: ["dir1", "list1", "dir2", "list2"],
        format: function(o) {
          return "simulcast:%s %s" + (o.dir2 ? " %s %s" : "");
        }
      },
      {
        name: "simulcast_03",
        reg: /^simulcast:[\s\t]+([\S+\s\t]+)$/,
        names: ["value"],
        format: "simulcast: %s"
      },
      {
        name: "framerate",
        reg: /^framerate:(\d+(?:$|\.\d+))/,
        format: "framerate:%s"
      },
      {
        name: "sourceFilter",
        reg: /^source-filter: *(excl|incl) (\S*) (IP4|IP6|\*) (\S*) (.*)/,
        names: ["filterMode", "netType", "addressTypes", "destAddress", "srcList"],
        format: "source-filter: %s %s %s %s %s"
      },
      {
        name: "bundleOnly",
        reg: /^(bundle-only)/
      },
      {
        name: "label",
        reg: /^label:(.+)/,
        format: "label:%s"
      },
      {
        name: "sctpPort",
        reg: /^sctp-port:(\d+)$/,
        format: "sctp-port:%s"
      },
      {
        name: "maxMessageSize",
        reg: /^max-message-size:(\d+)$/,
        format: "max-message-size:%s"
      },
      {
        push: "tsRefClocks",
        reg: /^ts-refclk:([^\s=]*)(?:=(\S*))?/,
        names: ["clksrc", "clksrcExt"],
        format: function(o) {
          return "ts-refclk:%s" + (o.clksrcExt != null ? "=%s" : "");
        }
      },
      {
        name: "mediaClk",
        reg: /^mediaclk:(?:id=(\S*))? *([^\s=]*)(?:=(\S*))?(?: *rate=(\d+)\/(\d+))?/,
        names: ["id", "mediaClockName", "mediaClockValue", "rateNumerator", "rateDenominator"],
        format: function(o) {
          var str = "mediaclk:";
          str += o.id != null ? "id=%s %s" : "%v%s";
          str += o.mediaClockValue != null ? "=%s" : "";
          str += o.rateNumerator != null ? " rate=%s" : "";
          str += o.rateDenominator != null ? "/%s" : "";
          return str;
        }
      },
      {
        name: "keywords",
        reg: /^keywds:(.+)$/,
        format: "keywds:%s"
      },
      {
        name: "content",
        reg: /^content:(.+)/,
        format: "content:%s"
      },
      {
        name: "bfcpFloorCtrl",
        reg: /^floorctrl:(c-only|s-only|c-s)/,
        format: "floorctrl:%s"
      },
      {
        name: "bfcpConfId",
        reg: /^confid:(\d+)/,
        format: "confid:%s"
      },
      {
        name: "bfcpUserId",
        reg: /^userid:(\d+)/,
        format: "userid:%s"
      },
      {
        name: "bfcpFloorId",
        reg: /^floorid:(.+) (?:m-stream|mstrm):(.+)/,
        names: ["id", "mStream"],
        format: "floorid:%s mstrm:%s"
      },
      {
        push: "invalid",
        names: ["value"]
      }
    ]
  };
  Object.keys(grammar).forEach(function(key) {
    var objs = grammar[key];
    objs.forEach(function(obj) {
      if (!obj.reg) {
        obj.reg = /(.*)/;
      }
      if (!obj.format) {
        obj.format = "%s";
      }
    });
  });
});

// node_modules/sdp-transform/lib/parser.js
var require_parser = __commonJS(function(exports) {
  var toIntIfInt = function(v) {
    return String(Number(v)) === v ? Number(v) : v;
  };
  var attachProperties = function(match, location2, names, rawName) {
    if (rawName && !names) {
      location2[rawName] = toIntIfInt(match[1]);
    } else {
      for (var i = 0;i < names.length; i += 1) {
        if (match[i + 1] != null) {
          location2[names[i]] = toIntIfInt(match[i + 1]);
        }
      }
    }
  };
  var parseReg = function(obj, location2, content) {
    var needsBlank = obj.name && obj.names;
    if (obj.push && !location2[obj.push]) {
      location2[obj.push] = [];
    } else if (needsBlank && !location2[obj.name]) {
      location2[obj.name] = {};
    }
    var keyLocation = obj.push ? {} : needsBlank ? location2[obj.name] : location2;
    attachProperties(content.match(obj.reg), keyLocation, obj.names, obj.name);
    if (obj.push) {
      location2[obj.push].push(keyLocation);
    }
  };
  var grammar = require_grammar();
  var validLine = RegExp.prototype.test.bind(/^([a-z])=(.*)/);
  exports.parse = function(sdp) {
    var session = {}, media = [], location2 = session;
    sdp.split(/(\r\n|\r|\n)/).filter(validLine).forEach(function(l) {
      var type = l[0];
      var content = l.slice(2);
      if (type === "m") {
        media.push({ rtp: [], fmtp: [] });
        location2 = media[media.length - 1];
      }
      for (var j = 0;j < (grammar[type] || []).length; j += 1) {
        var obj = grammar[type][j];
        if (obj.reg.test(content)) {
          return parseReg(obj, location2, content);
        }
      }
    });
    session.media = media;
    return session;
  };
  var paramReducer = function(acc, expr) {
    var s = expr.split(/=(.+)/, 2);
    if (s.length === 2) {
      acc[s[0]] = toIntIfInt(s[1]);
    } else if (s.length === 1 && expr.length > 1) {
      acc[s[0]] = undefined;
    }
    return acc;
  };
  exports.parseParams = function(str) {
    return str.split(/;\s?/).reduce(paramReducer, {});
  };
  exports.parseFmtpConfig = exports.parseParams;
  exports.parsePayloads = function(str) {
    return str.toString().split(" ").map(Number);
  };
  exports.parseRemoteCandidates = function(str) {
    var candidates = [];
    var parts = str.split(" ").map(toIntIfInt);
    for (var i = 0;i < parts.length; i += 3) {
      candidates.push({
        component: parts[i],
        ip: parts[i + 1],
        port: parts[i + 2]
      });
    }
    return candidates;
  };
  exports.parseImageAttributes = function(str) {
    return str.split(" ").map(function(item) {
      return item.substring(1, item.length - 1).split(",").reduce(paramReducer, {});
    });
  };
  exports.parseSimulcastStreamList = function(str) {
    return str.split(";").map(function(stream) {
      return stream.split(",").map(function(format) {
        var scid, paused = false;
        if (format[0] !== "~") {
          scid = toIntIfInt(format);
        } else {
          scid = toIntIfInt(format.substring(1, format.length));
          paused = true;
        }
        return {
          scid,
          paused
        };
      });
    });
  };
});

// node_modules/sdp-transform/lib/writer.js
var require_writer = __commonJS(function(exports, module) {
  var grammar = require_grammar();
  var formatRegExp = /%[sdv%]/g;
  var format = function(formatStr) {
    var i = 1;
    var args = arguments;
    var len = args.length;
    return formatStr.replace(formatRegExp, function(x) {
      if (i >= len) {
        return x;
      }
      var arg = args[i];
      i += 1;
      switch (x) {
        case "%%":
          return "%";
        case "%s":
          return String(arg);
        case "%d":
          return Number(arg);
        case "%v":
          return "";
      }
    });
  };
  var makeLine = function(type, obj, location2) {
    var str = obj.format instanceof Function ? obj.format(obj.push ? location2 : location2[obj.name]) : obj.format;
    var args = [type + "=" + str];
    if (obj.names) {
      for (var i = 0;i < obj.names.length; i += 1) {
        var n = obj.names[i];
        if (obj.name) {
          args.push(location2[obj.name][n]);
        } else {
          args.push(location2[obj.names[i]]);
        }
      }
    } else {
      args.push(location2[obj.name]);
    }
    return format.apply(null, args);
  };
  var defaultOuterOrder = [
    "v",
    "o",
    "s",
    "i",
    "u",
    "e",
    "p",
    "c",
    "b",
    "t",
    "r",
    "z",
    "a"
  ];
  var defaultInnerOrder = ["i", "c", "b", "a"];
  module.exports = function(session, opts) {
    opts = opts || {};
    if (session.version == null) {
      session.version = 0;
    }
    if (session.name == null) {
      session.name = " ";
    }
    session.media.forEach(function(mLine) {
      if (mLine.payloads == null) {
        mLine.payloads = "";
      }
    });
    var outerOrder = opts.outerOrder || defaultOuterOrder;
    var innerOrder = opts.innerOrder || defaultInnerOrder;
    var sdp = [];
    outerOrder.forEach(function(type) {
      grammar[type].forEach(function(obj) {
        if (obj.name in session && session[obj.name] != null) {
          sdp.push(makeLine(type, obj, session));
        } else if (obj.push in session && session[obj.push] != null) {
          session[obj.push].forEach(function(el) {
            sdp.push(makeLine(type, obj, el));
          });
        }
      });
    });
    session.media.forEach(function(mLine) {
      sdp.push(makeLine("m", grammar.m[0], mLine));
      innerOrder.forEach(function(type) {
        grammar[type].forEach(function(obj) {
          if (obj.name in mLine && mLine[obj.name] != null) {
            sdp.push(makeLine(type, obj, mLine));
          } else if (obj.push in mLine && mLine[obj.push] != null) {
            mLine[obj.push].forEach(function(el) {
              sdp.push(makeLine(type, obj, el));
            });
          }
        });
      });
    });
    return sdp.join(`\r
`) + `\r
`;
  };
});

// src/shared/constants.ts
var SAMPLE_RATE = 48000;
var FRAME_CHANNELS = 2;
var FRAME_BITS = 16;
var FRAME_SAMPLES = 960;
var FRAME_BYTES = FRAME_SAMPLES * FRAME_CHANNELS * (FRAME_BITS / 8);
var BYTES_PER_SAMPLE_FRAME = FRAME_CHANNELS * (FRAME_BITS / 8);
var PCM_BLOCK_SAMPLES = 4096;
function frameSamplesFor(frameMs) {
  return frameMs * 48;
}
function isOpusFrameSize(value) {
  return value === 5 || value === 10 || value === 20;
}
var PCM_FORMAT = {
  sampleRate: SAMPLE_RATE,
  channels: FRAME_CHANNELS,
  bitsPerSample: FRAME_BITS
};
var OPUS_BITRATE = 128000;
var OPUS_FMTP = `minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=${OPUS_BITRATE}`;
var BROWSER_FMTP = `${OPUS_FMTP};usedtx=0`;
var FLAC_CHANNEL_LABEL = "solocast.media";
var FLAC_CHANNEL_PROTOCOL = "solocast.flac.1";
var FLAC_BLOCK_SAMPLES = PCM_BLOCK_SAMPLES;
var FLAC_MAX_BLOCK_SAMPLES = FLAC_BLOCK_SAMPLES;
var FLAC_MAX_MESSAGE_BYTES = 65536;
var FLAC_HIGH_WATERMARK_BYTES = 1024 * 1024;
var FLAC_LOW_WATERMARK_BYTES = 256 * 1024;
var FLAC_LIVE_CONGESTION_MS = 2000;
var STATUS_MAX_LINES = 50;
var CAST_LABEL_MAX = 40;
var STATUS_TIME_CHARS = 8;
var VOLUME_DEBOUNCE_MS = 200;
var CACHED_MESSAGE_LIMIT = 12;
var CONNECT_TIMEOUT_MS = 1e4;
var ICE_GATHER_TIMEOUT_MS = 5000;
var EOS_WAIT_MS = 200;
var FINISH_TIMEOUT_MS = 1e4;
var FLAC_INIT_TIMEOUT_MS = 1e4;
var MAX_MESSAGE_BYTES = 65536;
var MAX_ERROR_TEXT = 200;
var MAX_VOLUME = 150;
var MAX_SEQ = 65535;
var MAX_TIMESTAMP = 4294967295;

// node_modules/sdp-transform/lib/index.js
var parser = require_parser();
var writer = require_writer();
var grammar = require_grammar();
var $parse = parser.parse;
var $parseParams = parser.parseParams;
var $parseFmtpConfig = parser.parseFmtpConfig;
var $parsePayloads = parser.parsePayloads;
var $parseRemoteCandidates = parser.parseRemoteCandidates;
var $parseImageAttributes = parser.parseImageAttributes;
var $parseSimulcastStreamList = parser.parseSimulcastStreamList;

// src/shared/errors.ts
class SignalError extends Error {
  code;
  fatal;
  scope;
  sessionId;
  offerId;
  handshake;
  profile;
  constructor(code, message, fatal = true, options = {}) {
    super(message);
    this.name = "SignalError";
    this.code = code;
    this.fatal = fatal;
    this.scope = options.scope ?? "connection";
    this.sessionId = options.id?.sessionId;
    this.offerId = options.id?.offerId;
    this.handshake = options.handshake ?? false;
    this.profile = options.profile;
  }
}

// src/shared/latency-profile.ts
var PROFILE_SPECS = {
  "20-320": { frameMs: 20, prebufferMs: 240, reorderWindowMs: 80, playbackLatencyMs: 80, rtpIdleTimeoutMs: 30000, nack: { delayFrames: 2, retryFrames: 3, marginFrames: 2 } },
  "20-280": { frameMs: 20, prebufferMs: 200, reorderWindowMs: 80, playbackLatencyMs: 80, rtpIdleTimeoutMs: 30000, nack: { delayFrames: 2, retryFrames: 3, marginFrames: 2 } },
  "20-240": { frameMs: 20, prebufferMs: 160, reorderWindowMs: 60, playbackLatencyMs: 80, rtpIdleTimeoutMs: 30000, nack: { delayFrames: 2, retryFrames: 3, marginFrames: 1 } },
  "20-200": { frameMs: 20, prebufferMs: 120, reorderWindowMs: 40, playbackLatencyMs: 80, rtpIdleTimeoutMs: 30000, nack: { delayFrames: 2, retryFrames: 1, marginFrames: 1 } },
  "10-160": { frameMs: 10, prebufferMs: 120, reorderWindowMs: 40, playbackLatencyMs: 40, rtpIdleTimeoutMs: 30000, nack: { delayFrames: 1, retryFrames: 3, marginFrames: 2 } },
  "10-140": { frameMs: 10, prebufferMs: 100, reorderWindowMs: 40, playbackLatencyMs: 40, rtpIdleTimeoutMs: 30000, nack: { delayFrames: 1, retryFrames: 3, marginFrames: 2 } },
  "10-120": { frameMs: 10, prebufferMs: 80, reorderWindowMs: 30, playbackLatencyMs: 40, rtpIdleTimeoutMs: 30000, nack: { delayFrames: 1, retryFrames: 2, marginFrames: 2 } },
  "10-100": { frameMs: 10, prebufferMs: 60, reorderWindowMs: 20, playbackLatencyMs: 40, rtpIdleTimeoutMs: 30000, nack: { delayFrames: 1, retryFrames: 1, marginFrames: 1 } },
  "5-70": { frameMs: 5, prebufferMs: 50, reorderWindowMs: 20, playbackLatencyMs: 20, rtpIdleTimeoutMs: 1e4, nack: null },
  "5-60": { frameMs: 5, prebufferMs: 40, reorderWindowMs: 20, playbackLatencyMs: 20, rtpIdleTimeoutMs: 1e4, nack: null },
  "5-50": { frameMs: 5, prebufferMs: 30, reorderWindowMs: 15, playbackLatencyMs: 20, rtpIdleTimeoutMs: 1e4, nack: null },
  "5-40": { frameMs: 5, prebufferMs: 20, reorderWindowMs: 10, playbackLatencyMs: 20, rtpIdleTimeoutMs: 1e4, nack: null }
};
function makeLatencyProfile(name) {
  const spec = PROFILE_SPECS[name];
  if (name !== `${spec.frameMs}-${spec.prebufferMs + spec.playbackLatencyMs}`) {
    throw new RangeError(`profile ID does not match frame and nominal receiver buffer: ${name}`);
  }
  return Object.freeze({
    ...spec,
    name,
    frameSamples: frameSamplesFor(spec.frameMs),
    fecAllowed: spec.frameMs !== 5,
    maxBufferMs: spec.prebufferMs + Math.max(10 * spec.frameMs, 100),
    nackSchedulerMs: 5,
    nack: spec.nack ? Object.freeze({ ...spec.nack }) : null
  });
}
var LATENCY_PROFILES = Object.freeze({
  "20-320": makeLatencyProfile("20-320"),
  "20-280": makeLatencyProfile("20-280"),
  "20-240": makeLatencyProfile("20-240"),
  "20-200": makeLatencyProfile("20-200"),
  "10-160": makeLatencyProfile("10-160"),
  "10-140": makeLatencyProfile("10-140"),
  "10-120": makeLatencyProfile("10-120"),
  "10-100": makeLatencyProfile("10-100"),
  "5-70": makeLatencyProfile("5-70"),
  "5-60": makeLatencyProfile("5-60"),
  "5-50": makeLatencyProfile("5-50"),
  "5-40": makeLatencyProfile("5-40")
});
var DEFAULT_LATENCY_PROFILE_NAME = "20-280";
var DEFAULT_LATENCY_PROFILE = LATENCY_PROFILES[DEFAULT_LATENCY_PROFILE_NAME];
var LATENCY_PROFILE_NAMES = Object.keys(LATENCY_PROFILES);
function isLatencyProfileName(value) {
  return typeof value === "string" && Object.hasOwn(LATENCY_PROFILES, value);
}
function opusFrameMs(profile) {
  if (typeof profile !== "string") {
    return profile.frameMs;
  }
  if (!isLatencyProfileName(profile)) {
    throw new RangeError(`unknown Opus profile: ${profile}`);
  }
  const frameMs = LATENCY_PROFILES[profile].frameMs;
  if (!isOpusFrameSize(frameMs)) {
    throw new RangeError(`invalid Opus frame size in profile: ${profile}`);
  }
  return frameMs;
}

// src/shared/sdp-profile.ts
var SECURE_RTP_PROTOCOLS = new Set([
  "UDP/TLS/RTP/SAVPF",
  "UDP/TLS/RTP/SAVP",
  "RTP/SAVPF",
  "RTP/SAVP"
]);
function invalid(kind, message) {
  throw new SignalError(`invalid_${kind}`, `invalid ${kind}: ${message}`);
}
function parseSdp(kind, sdp) {
  try {
    return $parse(sdp);
  } catch {
    return invalid(kind, "malformed SDP");
  }
}
function validPayloadType(payload) {
  return Number.isInteger(payload) && payload >= 0 && payload <= 127;
}
function payloadTokens(media) {
  const payloads = media.payloads;
  if (Array.isArray(payloads)) {
    return payloads.map(String);
  }
  if (typeof payloads === "number") {
    return [String(payloads)];
  }
  return typeof payloads === "string" ? payloads.trim().split(/\s+/).filter(Boolean) : [];
}
function audioPayloadTypes(kind, media) {
  const tokens = payloadTokens(media);
  if (tokens.length === 0) {
    return invalid(kind, "audio media has no payload types");
  }
  if (tokens.some((token) => !/^\d+$/.test(token))) {
    return invalid(kind, "audio media has an invalid payload type");
  }
  const payloads = tokens.map(Number);
  if (payloads.some((payload) => !validPayloadType(payload))) {
    return invalid(kind, "audio media has an invalid payload type");
  }
  return payloads;
}
function numericParameter(value) {
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN;
}
function validateOpusFmtp(kind, media, payloadType, frameMs) {
  let fec = false;
  for (const fmtp of (media.fmtp ?? []).filter((entry) => entry.payload === payloadType)) {
    for (const rawParameter of fmtp.config.split(";")) {
      const parameter = rawParameter.trim();
      if (!parameter) {
        continue;
      }
      const separator = parameter.indexOf("=");
      const name = (separator < 0 ? parameter : parameter.slice(0, separator)).trim().toLowerCase();
      const rawValue = separator < 0 ? undefined : parameter.slice(separator + 1).trim();
      const value = numericParameter(rawValue);
      if (name === "ptime" && value !== frameMs) {
        invalid(kind, `Opus ptime must be ${frameMs}`);
      } else if (name === "minptime" && value !== Math.min(frameMs, 10)) {
        invalid(kind, `Opus minptime must be ${Math.min(frameMs, 10)}`);
      } else if (name === "maxptime" && (!Number.isFinite(value) || value < frameMs)) {
        invalid(kind, `Opus maxptime must be at least ${frameMs}`);
      } else if (name === "maxaveragebitrate" && (!Number.isFinite(value) || value > OPUS_BITRATE)) {
        invalid(kind, `Opus maxaveragebitrate must not exceed ${OPUS_BITRATE}`);
      } else if (name === "maxplaybackrate" && value !== 0 && value !== 48000) {
        invalid(kind, "Opus maxplaybackrate must be 0 or 48000");
      } else if (name === "usedtx" && value !== 0) {
        invalid(kind, "Opus usedtx must be 0");
      } else if ((name === "stereo" || name === "sprop-stereo") && value !== 1) {
        invalid(kind, `Opus ${name} must be 1 when present`);
      } else if (name === "useinbandfec") {
        if (value !== 0 && value !== 1) {
          invalid(kind, "Opus useinbandfec must be 0 or 1");
        }
        if (frameMs === 5 && value !== 0) {
          invalid(kind, "Opus useinbandfec must be 0 at 5 ms");
        }
        fec = value === 1;
      }
    }
  }
  return fec;
}
function selectOpusPayload(kind, media) {
  const payloads = audioPayloadTypes(kind, media);
  const opusMappings = (media.rtp ?? []).filter((rtp) => rtp.codec.toLowerCase() === "opus");
  if (opusMappings.length === 0) {
    return invalid(kind, "missing Opus rtpmap");
  }
  if (opusMappings.some((rtp) => !validPayloadType(rtp.payload))) {
    return invalid(kind, "invalid Opus payload type");
  }
  const compatible = opusMappings.filter((rtp) => rtp.rate === 48000 && rtp.encoding === 2);
  if (compatible.length === 0) {
    return invalid(kind, "Opus rtpmap must be opus/48000/2");
  }
  const selected = compatible.filter((rtp) => payloads.includes(rtp.payload));
  if (selected.length === 0) {
    return invalid(kind, "Opus payload type is not advertised in the audio m-line");
  }
  if (selected.length > 1) {
    return invalid(kind, "multiple Opus payload types are ambiguous");
  }
  return selected[0].payload;
}
function hasBareNack(media, payloadType) {
  return media.rtcpFb?.some((feedback) => (feedback.payload === "*" || feedback.payload === payloadType) && feedback.type.toLowerCase() === "nack" && !feedback.subtype) ?? false;
}
function hasDataChannel(media) {
  return payloadTokens(media).some((format) => format.toLowerCase() === "webrtc-datachannel") || media.sctpmap?.app?.toLowerCase() === "webrtc-datachannel";
}
function validateCommon(kind, session, media, requireHostCandidate = false) {
  const iceUfrag = media.iceUfrag ?? session.iceUfrag;
  const icePwd = media.icePwd ?? session.icePwd;
  const fingerprint = media.fingerprint ?? session.fingerprint;
  if (!iceUfrag) {
    invalid(kind, "missing ICE ufrag");
  }
  if (!icePwd) {
    invalid(kind, "missing ICE pwd");
  }
  if (!fingerprint?.type || !fingerprint.hash) {
    invalid(kind, "missing DTLS fingerprint");
  }
  const hostRequired = kind === "offer" || requireHostCandidate || (media.candidates?.length ?? 0) > 0;
  if (hostRequired && !media.candidates?.some((candidate) => candidate.type.toLowerCase() === "host")) {
    invalid(kind, "missing host ICE candidate");
  }
}
function validateSdp(kind, codec, sdp, opusProfile, requireHostCandidate = false) {
  const session = parseSdp(kind, sdp);
  if (session.version !== 0) {
    invalid(kind, "SDP version must be 0");
  }
  if (session.media.length !== 1) {
    invalid(kind, `${codec} requires exactly one media section`);
  }
  const media = session.media[0];
  const mediaType = typeof media.type === "string" ? media.type.toLowerCase() : "";
  if (codec === "opus" && mediaType !== "audio") {
    invalid(kind, "Opus requires one audio m-line and no other media");
  }
  if (codec === "opus") {
    const protocol = typeof media.protocol === "string" ? media.protocol.toUpperCase() : "";
    if (!SECURE_RTP_PROTOCOLS.has(protocol)) {
      invalid(kind, "Opus requires a secure RTP m-line");
    }
  }
  if (codec === "flac") {
    const protocol = typeof media.protocol === "string" ? media.protocol.toUpperCase() : "";
    if (mediaType !== "application" || !["UDP/DTLS/SCTP", "TCP/DTLS/SCTP", "DTLS/SCTP"].includes(protocol)) {
      invalid(kind, "FLAC requires one application/SCTP m-line and no other media");
    }
    if (!hasDataChannel(media)) {
      invalid(kind, "FLAC requires an SDP DataChannel");
    }
  }
  validateCommon(kind, session, media, requireHostCandidate);
  const direction = media.direction ?? session.direction ?? "sendrecv";
  if (codec === "flac") {
    return { codec, sdp, direction, nack: false, fec: false };
  }
  if (!opusProfile) {
    invalid(kind, "missing Opus profile");
  }
  const { frameMs } = LATENCY_PROFILES[opusProfile];
  const allowedDirections = kind === "offer" ? ["sendonly", "sendrecv"] : ["recvonly", "sendrecv"];
  if (!allowedDirections.includes(direction)) {
    invalid(kind, `Opus ${kind} direction must be ${allowedDirections.join(" or ")}`);
  }
  if (media.rtcpMux !== "rtcp-mux") {
    invalid(kind, "Opus requires rtcp-mux");
  }
  if (media.ptime !== frameMs) {
    invalid(kind, `Opus ptime must be ${frameMs}`);
  }
  if (media.maxptime !== undefined && (!Number.isFinite(media.maxptime) || media.maxptime < frameMs)) {
    invalid(kind, `Opus maxptime must be at least ${frameMs}`);
  }
  const payloadType = selectOpusPayload(kind, media);
  const fec = validateOpusFmtp(kind, media, payloadType, frameMs);
  return {
    codec,
    sdp,
    direction,
    payloadType,
    nack: frameMs !== 5 && hasBareNack(media, payloadType),
    fec,
    opusProfile
  };
}
function validateOfferSdp(codec, sdp, profile = "20-280") {
  return validateSdp("offer", codec, sdp, profile);
}
function validateAnswerSdp(codec, offerProfile, answerSdp, options = {}) {
  if (offerProfile.codec !== codec) {
    invalid("answer", "offer and answer codecs do not match");
  }
  if (codec === "opus" && !offerProfile.opusProfile) {
    invalid("answer", "missing Opus profile in the offer");
  }
  const answer = validateSdp("answer", codec, answerSdp, offerProfile.opusProfile, options.requireHostCandidate);
  if (codec === "opus") {
    if (answer.payloadType !== offerProfile.payloadType) {
      invalid("answer", "Opus payload type does not match the offer");
    }
    if (answer.nack && !offerProfile.nack) {
      invalid("answer", "answer adds NACK that was not present in the offer");
    }
    return { ...answer, nack: answer.nack && offerProfile.nack };
  }
  return answer;
}
function opusFmtpForProfile(profile, browser = false) {
  const { frameMs } = LATENCY_PROFILES[profile];
  return `minptime=${Math.min(frameMs, 10)};useinbandfec=${frameMs === 5 ? 0 : 1};stereo=1;sprop-stereo=1;maxaveragebitrate=${OPUS_BITRATE}${browser ? ";usedtx=0" : ""}`;
}

// src/shared/cast-session.ts
class CastSession {
  peer;
  sender;
  volume;
  codecName;
  opusProfile;
  ids;
  timers;
  sessionState = "idle";
  wasReplaced = false;
  generation = 0;
  waiters = [];
  cached = [];
  constructor(options) {
    this.peer = options.peer;
    this.sender = options.sender;
    this.volume = options.volume;
    this.codecName = options.codec ?? "opus";
    this.opusProfile = options.opusProfile ?? (this.codecName === "opus" ? "20-280" : undefined);
    this.ids = options.ids ?? { sessionId: uuid(), offerId: uuid() };
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id)
    };
  }
  get state() {
    return this.sessionState;
  }
  get replaced() {
    return this.wasReplaced;
  }
  get sessionId() {
    return this.ids.sessionId;
  }
  get offerId() {
    return this.ids.offerId;
  }
  get codec() {
    return this.codecName;
  }
  onMessage(message) {
    if (this.sessionState === "done" || "v" in message && message.v !== 1) {
      return;
    }
    if (message.type === "error") {
      if (!message.fatal || message.sessionId && (message.sessionId !== this.ids.sessionId || message.offerId !== this.ids.offerId)) {
        return;
      }
      this.cut(Object.assign(new Error(message.message || message.code), {
        code: message.code,
        ...message.profile ? { profile: message.profile } : {}
      }));
      return;
    }
    if (message.type === "replaced") {
      if (!matches(message, this.ids)) {
        return;
      }
      this.wasReplaced = true;
      this.cut(new Error("replaced"));
      return;
    }
    if (!isSessionMessage(message) || !matches(message, this.ids)) {
      return;
    }
    const index = this.waiters.findIndex((waiter) => waiter.test(message));
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1);
      this.timers.clearTimeout(waiter?.timer);
      waiter?.resolve(message);
      return;
    }
    if (message.type === "answer" || message.type === "active" || message.type === "finished") {
      this.cached.push(message);
      if (this.cached.length > CACHED_MESSAGE_LIMIT) {
        this.cached.shift();
      }
    }
  }
  async start() {
    if (this.sessionState !== "idle") {
      throw new Error("already started");
    }
    this.sessionState = "connecting";
    const gen = ++this.generation;
    try {
      if (this.volume !== undefined) {
        this.sender.send({ v: 1, type: "volume", level: this.volume, seq: 1 });
      }
      const sdp = await this.peer.gatherOffer();
      this.ensure(gen);
      const offerProfile = this.codecName === "opus" ? validateOfferSdp("opus", sdp, this.opusProfile) : validateOfferSdp("flac", sdp);
      const answerPromise = this.waitFor((message) => message.type === "answer" && matches(message, this.ids), CONNECT_TIMEOUT_MS, "answer timeout");
      answerPromise.catch(() => {
        return;
      });
      this.sender.send({
        v: 1,
        type: "offer",
        ...this.ids,
        codec: this.codecName,
        format: PCM_FORMAT,
        ...this.codecName === "opus" ? { opus: { profile: this.opusProfile } } : {},
        sdp
      });
      const answer = await answerPromise;
      this.ensure(gen);
      if (answer.codec !== this.codecName) {
        throw new SignalError("invalid_answer", "answer codec does not match offer");
      }
      if (this.codecName === "opus" && answer.opus?.profile !== this.opusProfile) {
        throw new SignalError("invalid_answer", "answer Opus profile does not match offer");
      }
      validateAnswerSdp(this.codecName, offerProfile, answer.sdp);
      await this.peer.setAnswer(answer.sdp);
      this.ensure(gen);
      const activePromise = this.waitFor((message) => message.type === "active" && matches(message, this.ids), CONNECT_TIMEOUT_MS, "active timeout");
      activePromise.catch(() => {
        return;
      });
      await Promise.all([
        this.peer.waitConnected(CONNECT_TIMEOUT_MS),
        activePromise
      ]);
      this.ensure(gen);
      this.sessionState = "casting";
    } catch (err) {
      this.cut(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }
  async finish(finishOptions = {}) {
    if (this.sessionState !== "casting") {
      const err = new Error("not casting");
      this.cut(err);
      throw err;
    }
    this.sessionState = "finishing";
    const gen = ++this.generation;
    const timeout = this.deadline(FINISH_TIMEOUT_MS);
    try {
      const work = (async () => {
        if (this.codecName === "opus") {
          this.peer.stopSending();
          if (finishOptions.hold) {
            await this.delay(EOS_WAIT_MS);
            this.ensure(gen);
          }
        }
        const completed = this.waitFor((message) => message.type === "finished" && matches(message, this.ids), 0, "finished timeout");
        completed.catch(() => {
          return;
        });
        if (finishOptions.finalize) {
          await finishOptions.finalize();
          this.ensure(gen);
        }
        if (this.codecName === "opus") {
          const hasLast = finishOptions.seq !== undefined && finishOptions.timestamp !== undefined;
          this.sender.send({
            v: 1,
            type: "eos",
            ...this.ids,
            ...hasLast ? { lastSeq: finishOptions.seq, lastTimestamp: finishOptions.timestamp } : {}
          });
        } else if (!finishOptions.finalize) {
          throw new Error("missing FLAC finalizer");
        }
        await completed;
        this.ensure(gen);
      })();
      work.catch(() => {
        return;
      });
      await Promise.race([work, timeout.promise]);
      this.sessionState = "done";
      this.peer.close();
    } catch (err) {
      this.cut(err instanceof Error ? err : new Error(String(err)));
      throw err;
    } finally {
      timeout.cancel();
    }
  }
  abort() {
    this.cut(new Error("aborted"));
  }
  onSenderClose() {
    this.cut(new Error("signaling closed"));
  }
  cut(err) {
    if (this.sessionState === "done") {
      return;
    }
    this.sessionState = "done";
    this.generation += 1;
    for (const waiter of this.waiters.splice(0)) {
      this.timers.clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.peer.close();
  }
  ensure(gen) {
    if (this.sessionState === "done" || this.generation !== gen) {
      throw new Error("cast ended");
    }
  }
  delay(ms) {
    return new Promise((resolve) => this.timers.setTimeout(resolve, ms));
  }
  deadline(ms) {
    let timer;
    const promise = new Promise((_, reject) => {
      timer = this.timers.setTimeout(() => {
        const err = new Error("finished timeout");
        this.cut(err);
        reject(err);
      }, ms);
    });
    return {
      promise,
      cancel: () => this.timers.clearTimeout(timer)
    };
  }
  waitFor(test, timeoutMs, timeoutText) {
    const cachedIndex = this.cached.findIndex(test);
    if (cachedIndex >= 0) {
      return Promise.resolve(this.cached.splice(cachedIndex, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        test,
        resolve,
        reject,
        timer: undefined
      };
      if (timeoutMs > 0) {
        waiter.timer = this.timers.setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) {
            this.waiters.splice(index, 1);
          }
          reject(new Error(timeoutText));
        }, timeoutMs);
      }
      this.waiters.push(waiter);
    });
  }
}
function createCastSession(options) {
  return new CastSession(options);
}
function isSessionMessage(message) {
  return message.type === "answer" || message.type === "active" || message.type === "finished";
}
function matches(message, ids) {
  return message.sessionId === ids.sessionId && message.offerId === ids.offerId;
}
function uuid() {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject?.randomUUID) {
    return cryptoObject.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoObject?.getRandomValues) {
    cryptoObject.getRandomValues(bytes);
  } else {
    for (let i = 0;i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] ?? 0) & 15 | 64;
  bytes[8] = (bytes[8] ?? 0) & 63 | 128;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

// src/shared/guards.ts
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function asError(cause) {
  return cause instanceof Error ? cause : new Error(String(cause));
}

// src/shared/message-parser.ts
var textEncoder = new TextEncoder;
var KNOWN_MESSAGE_TYPES = new Set([
  "snapshot",
  "line",
  "hello",
  "ready",
  "volume",
  "error",
  "offer",
  "answer",
  "active",
  "finished",
  "replaced",
  "eos"
]);
function utf8Length(text) {
  return textEncoder.encode(text).byteLength;
}
function isVolumeLevel(level) {
  return typeof level === "number" && Number.isInteger(level) && level >= 0 && level <= MAX_VOLUME;
}
function isVolumeRevision(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isVolumeSeq(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
function isUuid(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}
function isCodec(value) {
  return value === "opus" || value === "flac";
}
function serializeMessage(message, maxBytes = MAX_MESSAGE_BYTES) {
  const serialized = JSON.stringify(message.type === "error" ? { ...message, message: message.message.slice(0, MAX_ERROR_TEXT) } : message);
  if (utf8Length(serialized) > maxBytes) {
    throw new SignalError("invalid_message", "message too large");
  }
  return serialized;
}
function parseServerMessageValue(value) {
  if (isRecord(value) && typeof value.type === "string" && !KNOWN_MESSAGE_TYPES.has(value.type)) {
    return;
  }
  return parseMessageValue(value);
}
function parseMessageValue(value) {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new SignalError("invalid_message", "invalid message");
  }
  if (value.type === "snapshot") {
    if (!Array.isArray(value.lines) || value.lines.some((line) => typeof line !== "string")) {
      throw new SignalError("invalid_message", "invalid snapshot");
    }
    if (value.level !== undefined && !isVolumeLevel(value.level)) {
      throw new SignalError("invalid_message", "invalid snapshot");
    }
    if (value.level === undefined !== (value.revision === undefined) || value.revision !== undefined && !isVolumeRevision(value.revision)) {
      throw new SignalError("invalid_message", "invalid snapshot");
    }
    return {
      type: "snapshot",
      lines: [...value.lines],
      ...value.level === undefined ? {} : { level: value.level, revision: value.revision }
    };
  }
  if (value.type === "line") {
    if (typeof value.text !== "string") {
      throw new SignalError("invalid_message", "invalid line");
    }
    return { type: "line", text: value.text };
  }
  if (value.v !== 1) {
    throw new SignalError("invalid_version", "unsupported protocol version");
  }
  if (value.type === "hello") {
    return readHello(value);
  }
  if (value.type === "ready") {
    return readReady(value);
  }
  if (value.type === "volume") {
    if (!isVolumeLevel(value.level)) {
      throw new SignalError("invalid_volume", "invalid volume", false);
    }
    if (value.revision !== undefined) {
      if (!isVolumeRevision(value.revision) || value.seq !== undefined || value.ack !== undefined && !isVolumeSeq(value.ack)) {
        throw new SignalError("invalid_volume", "invalid volume", false);
      }
      return {
        v: 1,
        type: "volume",
        level: value.level,
        revision: value.revision,
        ...value.ack === undefined ? {} : { ack: value.ack }
      };
    }
    if (!isVolumeSeq(value.seq) || value.ack !== undefined) {
      throw new SignalError("invalid_volume", "invalid volume", false);
    }
    return { v: 1, type: "volume", level: value.level, seq: value.seq };
  }
  if (value.type === "error") {
    if (typeof value.code !== "string" || !value.code || typeof value.message !== "string" || typeof value.fatal !== "boolean") {
      throw new SignalError("invalid_message", "invalid error");
    }
    const id = optionalId(value);
    return {
      v: 1,
      type: "error",
      code: value.code,
      fatal: value.fatal,
      message: value.message,
      ...isLatencyProfileName(value.profile) ? { profile: value.profile } : {},
      ...id
    };
  }
  const id = requiredId(value);
  if (value.type === "offer") {
    try {
      if (typeof value.sdp !== "string" || !value.sdp) {
        throw new SignalError("invalid_offer", "invalid sdp");
      }
      if (!isCodec(value.codec)) {
        throw new SignalError("unsupported_codec", "unsupported codec");
      }
      readFormat(value.format);
      const opus = readOpusSelection(value.opus, value.codec, "invalid_offer");
      return {
        v: 1,
        type: "offer",
        ...id,
        codec: value.codec,
        format: PCM_FORMAT,
        ...opus ? { opus } : {},
        sdp: value.sdp
      };
    } catch (error) {
      if (error instanceof SignalError && ["invalid_offer", "unsupported_codec", "unsupported_format", "unsupported_profile"].includes(error.code)) {
        throw new SignalError(error.code, error.message, true, { scope: "session", id });
      }
      throw error;
    }
  }
  if (value.type === "answer") {
    if (typeof value.sdp !== "string" || !value.sdp || !isCodec(value.codec)) {
      throw new SignalError("invalid_message", "invalid answer");
    }
    const opus = readOpusSelection(value.opus, value.codec, "invalid_answer");
    return { v: 1, type: "answer", ...id, codec: value.codec, ...opus ? { opus } : {}, sdp: value.sdp };
  }
  if (value.type === "active" || value.type === "finished") {
    return { v: 1, type: value.type, ...id };
  }
  if (value.type === "replaced") {
    const by = optionalReplacement(value);
    return { v: 1, type: "replaced", ...id, ...by };
  }
  if (value.type === "eos") {
    const hasSeq = value.lastSeq !== undefined;
    const hasTimestamp = value.lastTimestamp !== undefined;
    if (hasSeq !== hasTimestamp) {
      throw new SignalError("invalid_message", "invalid eos");
    }
    if (hasSeq && (!isIntegerRange(value.lastSeq, 0, MAX_SEQ) || !isIntegerRange(value.lastTimestamp, 0, MAX_TIMESTAMP))) {
      throw new SignalError("invalid_message", "invalid eos");
    }
    return {
      v: 1,
      type: "eos",
      ...id,
      ...hasSeq ? { lastSeq: value.lastSeq, lastTimestamp: value.lastTimestamp } : {}
    };
  }
  throw new SignalError("invalid_message", "invalid message");
}
function readHello(value) {
  const capabilities = readCapabilities(value.capabilities, "hello");
  if (value.token !== undefined && (typeof value.token !== "string" || value.token.length === 0 || utf8Length(value.token) > 256)) {
    throw new SignalError("invalid_message", "invalid hello token");
  }
  return {
    v: 1,
    type: "hello",
    capabilities,
    ...value.token === undefined ? {} : { token: value.token }
  };
}
function readReady(value) {
  if (value.maxMessageBytes !== MAX_MESSAGE_BYTES) {
    throw new SignalError("invalid_message", "invalid ready message limit");
  }
  return {
    v: 1,
    type: "ready",
    capabilities: readCapabilities(value.capabilities, "ready"),
    maxMessageBytes: value.maxMessageBytes
  };
}
function readCapabilities(value, kind) {
  if (!isRecord(value) || !Array.isArray(value.codecs)) {
    throw new SignalError("invalid_message", "invalid capabilities");
  }
  const codecs = readCapabilityStrings(value.codecs, "codec");
  const opus = kind === "hello" && !codecs.includes("opus") ? undefined : readOpusCapabilities(value.opus);
  if (kind === "hello" && codecs.includes("opus") && !opus?.frameSizes) {
    throw new SignalError("invalid_message", "missing Opus frame sizes");
  }
  if (kind === "ready" && codecs.includes("opus") && !opus?.profile) {
    throw new SignalError("invalid_message", "missing Opus profile");
  }
  return { codecs, ...opus ? { opus } : {} };
}
function readOpusCapabilities(value) {
  if (value === undefined) {
    return;
  }
  if (!isRecord(value) || !Array.isArray(value.features)) {
    throw new SignalError("invalid_message", "invalid Opus capabilities");
  }
  const features = readCapabilityStrings(value.features, "feature");
  let frameSizes;
  if (value.frameSizes !== undefined) {
    if (!Array.isArray(value.frameSizes) || value.frameSizes.length > 32 || value.frameSizes.some((item) => !Number.isInteger(item))) {
      throw new SignalError("invalid_message", "invalid Opus frame sizes");
    }
    frameSizes = [...new Set(value.frameSizes)];
  }
  let profile;
  if (value.profile !== undefined) {
    if (!isLatencyProfileName(value.profile)) {
      throw new SignalError("invalid_message", "invalid Opus profile");
    }
    profile = value.profile;
  }
  if (frameSizes === undefined && profile === undefined) {
    throw new SignalError("invalid_message", "empty Opus capabilities");
  }
  return { features, ...frameSizes ? { frameSizes } : {}, ...profile ? { profile } : {} };
}
function readOpusSelection(value, codec, errorCode) {
  if (codec === "flac") {
    if (value !== undefined) {
      throw new SignalError(errorCode, "Opus profile is not valid for FLAC");
    }
    return;
  }
  if (!isRecord(value) || typeof value.profile !== "string") {
    throw new SignalError(errorCode, "missing Opus profile");
  }
  if (!isLatencyProfileName(value.profile)) {
    throw new SignalError(errorCode === "invalid_offer" ? "unsupported_profile" : errorCode, "unsupported Opus profile");
  }
  return { profile: value.profile };
}
function readCapabilityStrings(values, kind) {
  if (values.length > 32 || values.some((value) => typeof value !== "string" || value.length === 0 || value.length > 64)) {
    throw new SignalError("invalid_message", `invalid ${kind} capabilities`);
  }
  return [...new Set(values)];
}
function requiredId(value) {
  if (!isUuid(value.sessionId) || !isUuid(value.offerId)) {
    throw new SignalError("invalid_message", "invalid session identifiers");
  }
  return { sessionId: value.sessionId, offerId: value.offerId };
}
function optionalId(value) {
  if (value.sessionId === undefined && value.offerId === undefined) {
    return {};
  }
  return requiredId(value);
}
function optionalReplacement(value) {
  if (value.bySessionId === undefined && value.byOfferId === undefined) {
    return {};
  }
  if (!isUuid(value.bySessionId) || !isUuid(value.byOfferId)) {
    throw new SignalError("invalid_message", "invalid replacement identifiers");
  }
  return { bySessionId: value.bySessionId, byOfferId: value.byOfferId };
}
function readFormat(value) {
  if (!isRecord(value) || value.sampleRate !== PCM_FORMAT.sampleRate || value.channels !== PCM_FORMAT.channels || value.bitsPerSample !== PCM_FORMAT.bitsPerSample) {
    throw new SignalError("unsupported_format", "unsupported PCM format");
  }
}
function isIntegerRange(value, min, max) {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

// src/shared/async.ts
async function withTimeout(promise, timeoutMs, message, code = "timeout") {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(message), { code })), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

// src/shared/flac-channel.ts
var FLAC_HEADER_BYTES = 24;
var FLAC_MAX_PAYLOAD_BYTES = FLAC_MAX_MESSAGE_BYTES - FLAC_HEADER_BYTES;
var FLAC_MAX_SAMPLE_INDEX = 0xffffffffffffffffn;
var FLAC_TYPE_INIT = 1;
var FLAC_TYPE_AUDIO = 2;
var FLAC_TYPE_END = 3;
var MAGIC_BYTES = new Uint8Array([83, 67, 70, 49]);
var MAX_UINT32 = 4294967295;
var MAX_SAFE_SAMPLE_INDEX = BigInt(Number.MAX_SAFE_INTEGER);
var TYPE_BY_NAME = {
  init: FLAC_TYPE_INIT,
  audio: FLAC_TYPE_AUDIO,
  end: FLAC_TYPE_END
};
function validateFlacFrame(frame) {
  if (typeof frame.sampleIndex !== "bigint" || frame.sampleIndex < 0n || frame.sampleIndex > FLAC_MAX_SAMPLE_INDEX) {
    throw new Error("invalid FLAC sampleIndex");
  }
  if (!Number.isInteger(frame.sampleCount) || frame.sampleCount < 0 || frame.sampleCount > MAX_UINT32) {
    throw new Error("invalid FLAC sampleCount");
  }
  if (!(frame.payload instanceof Uint8Array)) {
    throw new Error("invalid FLAC payload");
  }
  const payloadLength = frame.payload.byteLength;
  if (FLAC_HEADER_BYTES + payloadLength > FLAC_MAX_MESSAGE_BYTES) {
    throw new Error("FLAC message too large");
  }
  switch (frame.type) {
    case "init":
      if (frame.sampleIndex !== 0n || frame.sampleCount !== 0 || payloadLength === 0) {
        throw new Error("invalid FLAC init frame");
      }
      return;
    case "audio":
      if (frame.sampleCount < 1 || frame.sampleCount > FLAC_MAX_BLOCK_SAMPLES || payloadLength === 0) {
        throw new Error("invalid FLAC audio frame");
      }
      return;
    case "end":
      if (frame.sampleCount !== 0 || payloadLength !== 0) {
        throw new Error("invalid FLAC end frame");
      }
      return;
    default:
      throw new Error("invalid FLAC frame type");
  }
}
function encodeFlacFrame(frame) {
  validateFlacFrame(frame);
  const payloadLength = frame.payload.byteLength;
  const bytes = new Uint8Array(FLAC_HEADER_BYTES + payloadLength);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  bytes.set(MAGIC_BYTES, 0);
  view.setUint8(4, TYPE_BY_NAME[frame.type]);
  view.setUint8(5, 0);
  view.setUint16(6, 0, true);
  view.setBigUint64(8, frame.sampleIndex, true);
  view.setUint32(16, frame.sampleCount, true);
  view.setUint32(20, payloadLength, true);
  bytes.set(frame.payload, FLAC_HEADER_BYTES);
  return bytes;
}

// src/shared/data-channel.ts
function waitDataChannelOpen(channel, timeoutMs) {
  if (channel.readyState === "open") {
    return Promise.resolve();
  }
  if (channel.readyState === "closed" || channel.readyState === "closing") {
    return Promise.reject(new Error(`DataChannel ${channel.readyState}`));
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      channel.removeEventListener("open", onOpen);
      channel.removeEventListener("error", onError);
      channel.removeEventListener("close", onClose);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("DataChannel error"));
    };
    const onClose = () => {
      cleanup();
      reject(new Error("DataChannel closed"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("DataChannel open timeout"));
    }, timeoutMs);
    channel.addEventListener("open", onOpen);
    channel.addEventListener("error", onError);
    channel.addEventListener("close", onClose);
    if (channel.readyState === "open") {
      onOpen();
    }
  });
}

class FlacDataChannelWriter {
  channel;
  high;
  low;
  congestionMs;
  mapData;
  chain = Promise.resolve();
  aborted = false;
  endWasSent = false;
  abortWaiters = new Set;
  constructor(options) {
    this.channel = options.channel;
    this.high = options.highWatermark ?? FLAC_HIGH_WATERMARK_BYTES;
    this.low = options.lowWatermark ?? FLAC_LOW_WATERMARK_BYTES;
    this.congestionMs = options.congestionMs ?? FLAC_LIVE_CONGESTION_MS;
    this.mapData = options.mapData ?? ((bytes) => bytes);
    this.channel.bufferedAmountLowThreshold = this.low;
  }
  get endSent() {
    return this.endWasSent;
  }
  send(frame) {
    const bytes = encodeFlacFrame(frame);
    this.chain = this.chain.then(async () => {
      if (this.aborted) {
        throw new Error("DataChannel writer aborted");
      }
      if (this.channel.readyState !== "open") {
        throw new Error(`DataChannel ${this.channel.readyState}`);
      }
      if (this.channel.bufferedAmount > this.high) {
        await this.waitForAmount(this.low, this.congestionMs);
      }
      this.channel.send(this.mapData(bytes));
      if (frame.type === "end") {
        this.endWasSent = true;
      }
    });
    return this.chain;
  }
  async finish(endSampleIndex) {
    await this.send({ type: "end", sampleIndex: endSampleIndex, sampleCount: 0, payload: new Uint8Array });
    await this.waitForAmount(0, FINISH_TIMEOUT_MS, true);
  }
  abort() {
    if (this.aborted) {
      return;
    }
    this.aborted = true;
    for (const reject of this.abortWaiters) {
      reject();
    }
    this.abortWaiters.clear();
  }
  waitForAmount(target, timeoutMs, allowCloseAfterEnd = false) {
    if (this.aborted) {
      return Promise.reject(new Error("DataChannel writer aborted"));
    }
    if (this.channel.readyState === "closed" || this.channel.readyState === "closing") {
      if (allowCloseAfterEnd && this.endWasSent) {
        return Promise.resolve();
      }
      return Promise.reject(new Error(`DataChannel ${this.channel.readyState}`));
    }
    if (this.channel.bufferedAmount <= target) {
      return Promise.resolve();
    }
    this.channel.bufferedAmountLowThreshold = target;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.abortWaiters.delete(onAbort);
        this.channel.removeEventListener("bufferedamountlow", onChange);
        this.channel.removeEventListener("close", onClose);
        this.channel.removeEventListener("error", onError);
        this.channel.bufferedAmountLowThreshold = this.low;
      };
      const onChange = () => {
        if (this.channel.readyState === "closed" || this.channel.readyState === "closing") {
          onClose();
        } else if (this.channel.bufferedAmount <= target) {
          cleanup();
          resolve();
        }
      };
      const onClose = () => {
        cleanup();
        if (allowCloseAfterEnd && this.endWasSent && !this.aborted) {
          resolve();
        } else {
          reject(new Error(`DataChannel ${this.channel.readyState}`));
        }
      };
      const onError = () => {
        cleanup();
        reject(new Error("DataChannel error"));
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("DataChannel writer aborted"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(target === 0 ? "DataChannel drain timeout" : "DataChannel congestion"));
      }, timeoutMs);
      this.channel.addEventListener("bufferedamountlow", onChange);
      this.channel.addEventListener("close", onClose);
      this.channel.addEventListener("error", onError);
      this.abortWaiters.add(onAbort);
      onChange();
    });
  }
}
function createFlacDataChannelWriter(options) {
  return new FlacDataChannelWriter(options);
}

// src/server/frontend/devices.ts
function stopTracks(media) {
  media?.getTracks?.().forEach((track) => track.stop());
}
async function acquireCastAudio(isCurrent) {
  const { inputs, micDenied } = await audioInputs();
  const device = loopbackDevice(inputs);
  if (!isCurrent()) {
    return null;
  }
  const getUserMedia = navigator.mediaDevices.getUserMedia;
  let failedLabel;
  if (device && getUserMedia) {
    const media = await openLoopback(device.deviceId);
    if (!isCurrent()) {
      stopTracks(media);
      return null;
    }
    if (media?.getAudioTracks()[0]) {
      return { media, kind: "mic" };
    }
    stopTracks(media);
    failedLabel = device.label;
  }
  if (!isCurrent()) {
    return null;
  }
  const media = await openDisplay();
  if (!media?.getAudioTracks()[0]) {
    stopTracks(media);
    return { kind: "none", inputs: inputLabels(inputs), micDenied, failedLabel };
  }
  return { media, kind: "stream" };
}
function displayCancelled(err) {
  return !!err && typeof err === "object" && (err.name === "NotAllowedError" || err.name === "AbortError");
}
async function openDisplay() {
  if (!navigator.mediaDevices.getDisplayMedia) {
    return null;
  }
  const audio = {
    channelCount: { ideal: 2 },
    sampleRate: { ideal: 48000 },
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false
  };
  let media = null;
  try {
    media = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio,
      systemAudio: "include",
      monitorTypeSurfaces: "include"
    });
  } catch (err) {
    if (displayCancelled(err)) {
      throw err;
    }
  }
  if (media?.getAudioTracks()[0]) {
    return media;
  }
  stopTracks(media);
  try {
    media = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  } catch (err) {
    if (displayCancelled(err)) {
      throw err;
    }
    return null;
  }
  if (media?.getAudioTracks()[0]) {
    return media;
  }
  stopTracks(media);
  return null;
}
async function openLoopback(deviceId) {
  try {
    const media = await openMic(deviceId, false);
    if (media.getAudioTracks()[0]) {
      return media;
    }
    stopTracks(media);
  } catch (err) {
    console.error(err instanceof Error ? err.name || err : err);
    if (!err || err.name !== "OverconstrainedError") {
      return null;
    }
  }
  try {
    const media = await openMic(deviceId, true);
    if (media.getAudioTracks()[0]) {
      return media;
    }
    stopTracks(media);
  } catch (err) {
    console.error(err instanceof Error ? err.name || err : err);
  }
  return null;
}
async function audioInputs() {
  let devices = await navigator.mediaDevices.enumerateDevices();
  let inputs = devices.filter((device) => device.kind === "audioinput");
  if (!inputs.some((device) => device.label)) {
    try {
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
      probe.getTracks().forEach((track) => track.stop());
    } catch (err) {
      console.error(err);
      return { inputs, micDenied: true };
    }
    devices = await navigator.mediaDevices.enumerateDevices();
    inputs = devices.filter((device) => device.kind === "audioinput");
  }
  return { inputs, micDenied: false };
}
function inputLabels(inputs) {
  return inputs.map((device) => device.label).filter((label) => label);
}
function openMic(deviceId, relaxed) {
  const audio = { deviceId: { exact: deviceId } };
  if (!relaxed) {
    audio.echoCancellation = { ideal: false };
    audio.noiseSuppression = { ideal: false };
    audio.autoGainControl = { ideal: false };
    audio.channelCount = { ideal: 2 };
    audio.sampleRate = { ideal: 48000 };
  }
  return navigator.mediaDevices.getUserMedia({ audio });
}
var loopbackTiers = [
  /Monitor of /i,
  /stereo mix|stereomix|mikser stereo|miks stereo|mix wav|wave out|what u hear|what you hear|mix monitor/i,
  /cable output|cable input|vb-audio|voicemeeter|blackhole|black hole|loopback|soundtoaster/i
];
function loopbackDevice(inputs) {
  for (const tier of loopbackTiers) {
    const device = inputs.find((input) => tier.test(input.label));
    if (device) {
      return device;
    }
  }
  return;
}

// src/server/frontend/flac-encode-pump.ts
class FlacEncodePump {
  options;
  pending = [];
  pendingBytes = 0;
  pumpPromise;
  closed = false;
  failure;
  constructor(options) {
    this.options = options;
  }
  push(block) {
    if (this.closed) {
      return;
    }
    const byteLength = block.pcm.byteLength;
    if (this.pendingBytes + byteLength > this.options.maxPendingBytes) {
      throw new Error(`FLAC PCM queue congestion (limit ${this.options.maxPendingBytes} bytes)`);
    }
    this.pending.push(block);
    this.pendingBytes += byteLength;
    this.ensurePump();
  }
  async drain() {
    while (this.pending.length > 0 || this.pumpPromise) {
      if (!this.pumpPromise) {
        this.ensurePump();
      }
      const running = this.pumpPromise;
      if (running) {
        await running;
      }
    }
  }
  close(error) {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.failure = error;
    this.pending.length = 0;
    this.pendingBytes = 0;
  }
  ensurePump() {
    if (this.pumpPromise || this.closed) {
      return;
    }
    const running = this.pump();
    this.pumpPromise = running;
    running.then(() => this.settlePump(running), (cause) => {
      this.settlePump(running);
      this.options.onError(asError(cause));
    });
  }
  async pump() {
    while (this.pending.length > 0) {
      if (this.closed) {
        throw this.failure ?? new Error("FLAC capture aborted");
      }
      const block = this.pending.shift();
      if (!block) {
        return;
      }
      await this.options.encode(block.pcm.buffer);
      this.pendingBytes -= block.sampleCount * BYTES_PER_SAMPLE_FRAME;
    }
  }
  settlePump(running) {
    if (this.pumpPromise === running) {
      this.pumpPromise = undefined;
    }
    if (!this.closed && this.pending.length > 0) {
      this.ensurePump();
    }
  }
}

// src/server/frontend/flac-worker-client.ts
class FlacWorkerClient {
  worker;
  pending;
  nextId = 1;
  closed = false;
  failure;
  onError;
  constructor(worker, onError) {
    this.worker = worker;
    this.onError = onError;
    worker.addEventListener("message", this.onWorkerMessage);
    worker.addEventListener("error", this.onWorkerError);
    worker.addEventListener("messageerror", this.onWorkerMessageError);
  }
  request(command) {
    const activeWorker = this.worker;
    if (!activeWorker || this.closed) {
      return Promise.reject(this.failure ?? new Error("FLAC worker is unavailable"));
    }
    if (this.pending) {
      return Promise.reject(new Error("FLAC worker request concurrency violation"));
    }
    const id = this.nextId++;
    const request = { ...command, id };
    return new Promise((resolve, reject) => {
      this.pending = { id, resolve, reject };
      try {
        activeWorker.postMessage(request, command.type === "encode" ? [command.pcm] : []);
      } catch (cause) {
        this.pending = undefined;
        reject(asError(cause));
      }
    });
  }
  rejectPending(error) {
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(error);
  }
  close(error) {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.failure = error;
    this.rejectPending(error);
    const activeWorker = this.worker;
    this.worker = undefined;
    if (activeWorker) {
      activeWorker.removeEventListener("message", this.onWorkerMessage);
      activeWorker.removeEventListener("error", this.onWorkerError);
      activeWorker.removeEventListener("messageerror", this.onWorkerMessageError);
      activeWorker.terminate();
    }
  }
  onWorkerMessage = (event) => {
    if (!isRecord(event.data) || typeof event.data.id !== "number" || typeof event.data.type !== "string") {
      this.fail(new Error("Invalid FLAC worker message"));
      return;
    }
    const response = event.data;
    const pending = this.pending;
    if (!pending || pending.id !== response.id) {
      this.fail(new Error("Uncorrelated FLAC worker response"));
      return;
    }
    this.pending = undefined;
    if (response.type === "error") {
      pending.reject(new Error(response.message));
    } else {
      pending.resolve(response);
    }
  };
  onWorkerError = (event) => {
    event.preventDefault();
    const message = event.message;
    this.fail(new Error(message || "FLAC worker error"));
  };
  onWorkerMessageError = () => {
    this.fail(new Error("FLAC worker message deserialization failed"));
  };
  fail(error) {
    if (this.closed) {
      return;
    }
    this.onError(error);
  }
}

// src/server/frontend/flac-capture.ts
var OUTPUT_SAMPLE_RATE = SAMPLE_RATE;
var OUTPUT_BLOCK_SAMPLES = PCM_BLOCK_SAMPLES;
var DEFAULT_PENDING_PCM_BYTES = 1024 * 1024;

class FlacCapture {
  options;
  writer;
  pump;
  context;
  source;
  node;
  workerClient;
  preparePromise;
  activationPromise;
  finishPromise;
  flushWaiter;
  initialBlock;
  workletActive = false;
  closed = false;
  finished = false;
  failure;
  onProcessorError = () => {
    this.fail(new Error("FLAC AudioWorklet processor error"));
  };
  onChannelError = () => {
    this.fail(new Error("FLAC DataChannel error"));
  };
  onChannelClose = () => {
    if (!this.finished && !this.writer.endSent) {
      this.fail(new Error("FLAC DataChannel closed"));
    }
  };
  onWorkletMessage = (event) => {
    if (!isRecord(event.data) || typeof event.data.type !== "string") {
      this.fail(new Error("Invalid FLAC AudioWorklet message"));
      return;
    }
    if (event.data.type === "flushed") {
      this.workletActive = false;
      const waiter = this.flushWaiter;
      this.flushWaiter = undefined;
      waiter?.resolve();
      return;
    }
    if (event.data.type !== "pcm" || !this.workletActive || this.closed) {
      return;
    }
    const sampleCount = event.data.sampleCount;
    if (!(event.data.pcm instanceof ArrayBuffer) || !Number.isInteger(sampleCount) || typeof sampleCount !== "number" || sampleCount < 1 || sampleCount > OUTPUT_BLOCK_SAMPLES || event.data.pcm.byteLength !== sampleCount * BYTES_PER_SAMPLE_FRAME) {
      this.fail(new Error("Invalid FLAC PCM block"));
      return;
    }
    try {
      this.pump.push({ pcm: new Uint8Array(event.data.pcm), sampleCount });
    } catch (cause) {
      this.fail(asError(cause));
    }
  };
  constructor(options) {
    this.options = options;
    this.writer = createFlacDataChannelWriter({ channel: options.channel });
    const maxPendingPcmBytes = options.maxPendingPcmBytes ?? DEFAULT_PENDING_PCM_BYTES;
    if (!Number.isSafeInteger(maxPendingPcmBytes) || maxPendingPcmBytes < BYTES_PER_SAMPLE_FRAME) {
      throw new RangeError("maxPendingPcmBytes must be a positive safe integer");
    }
    this.pump = new FlacEncodePump({
      maxPendingBytes: maxPendingPcmBytes,
      encode: async (pcm) => {
        const response = await this.requestWorker({ type: "encode", pcm });
        if (response.type !== "encoded") {
          throw new Error(`Unexpected FLAC worker response: ${response.type}`);
        }
        for (const block of response.blocks) {
          await this.writer.send(block);
        }
      },
      onError: (error) => this.fail(error)
    });
  }
  prepare() {
    if (this.closed) {
      return Promise.reject(this.failure ?? new Error("FLAC capture is closed"));
    }
    this.preparePromise ??= withTimeout(this.prepareResources(), this.options.initTimeoutMs ?? FLAC_INIT_TIMEOUT_MS, "FLAC initialization timeout", "flac_init_timeout").catch((cause) => {
      const error = asError(cause);
      this.abort();
      throw error;
    });
    return this.preparePromise;
  }
  start() {
    this.activationPromise ??= (async () => {
      await this.prepare();
      await this.activateCapture();
    })().catch((cause) => {
      const error = asError(cause);
      this.abort();
      throw error;
    });
    return this.activationPromise;
  }
  finish() {
    if (this.finished) {
      return Promise.resolve();
    }
    if (this.closed) {
      return Promise.reject(this.failure ?? new Error("FLAC capture is closed"));
    }
    this.finishPromise ??= this.finalize().catch((cause) => {
      const error = asError(cause);
      this.fail(error);
      throw error;
    });
    return this.finishPromise;
  }
  abort() {
    if (this.closed) {
      return;
    }
    this.close(this.failure ?? new Error("FLAC capture aborted"));
  }
  async prepareResources() {
    const contextFactory = this.options.contextFactory ?? defaultContextFactory;
    const workerFactory = this.options.workerFactory ?? defaultWorkerFactory;
    this.context = contextFactory();
    this.workerClient = new FlacWorkerClient(workerFactory(), (error) => this.fail(error));
    const workletReady = this.context.audioWorklet.addModule(this.options.workletUrl ?? "/pcm-worklet.js");
    const [initResponse] = await Promise.all([
      this.requestWorker({ type: "init" }),
      workletReady
    ]);
    if (this.closed) {
      throw this.failure ?? new Error("FLAC capture aborted");
    }
    if (initResponse.type !== "init") {
      throw new Error(`Unexpected FLAC worker response: ${initResponse.type}`);
    }
    this.initialBlock = initResponse.init;
    if (this.context.state !== "running") {
      await this.context.resume();
    }
    if (this.closed) {
      throw this.failure ?? new Error("FLAC capture aborted");
    }
    this.source = this.context.createMediaStreamSource(this.options.stream);
    this.node = new AudioWorkletNode(this.context, "solocast-pcm", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        inputSampleRate: this.context.sampleRate,
        outputSampleRate: OUTPUT_SAMPLE_RATE,
        blockSamples: OUTPUT_BLOCK_SAMPLES
      }
    });
    this.node.port.onmessage = this.onWorkletMessage;
    this.node.addEventListener("processorerror", this.onProcessorError);
  }
  async activateCapture() {
    if (!this.initialBlock || !this.node || !this.source || !this.context || this.closed) {
      throw this.failure ?? new Error("FLAC capture is not prepared");
    }
    await this.writer.send(this.initialBlock);
    if (this.closed) {
      throw this.failure ?? new Error("FLAC capture aborted");
    }
    this.options.channel.addEventListener("error", this.onChannelError);
    this.options.channel.addEventListener("close", this.onChannelClose);
    this.workletActive = true;
    this.source.connect(this.node);
    this.node.connect(this.context.destination);
  }
  async finalize() {
    await this.start();
    if (!this.node || this.closed) {
      throw this.failure ?? new Error("FLAC AudioWorklet is unavailable");
    }
    const flushed = new Promise((resolve, reject) => {
      this.flushWaiter = { resolve, reject };
    });
    try {
      this.node.port.postMessage({ type: "flush" });
    } catch (cause) {
      this.flushWaiter = undefined;
      throw cause;
    }
    await flushed;
    await this.pump.drain();
    if (this.closed) {
      throw this.failure ?? new Error("FLAC capture aborted");
    }
    const response = await this.requestWorker({ type: "finish" });
    if (response.type !== "finished") {
      throw new Error(`Unexpected FLAC worker response: ${response.type}`);
    }
    for (const block of response.blocks) {
      await this.writer.send(block);
    }
    await this.writer.finish(response.sampleIndex);
    if (this.closed) {
      throw this.failure ?? new Error("FLAC capture aborted");
    }
    this.finished = true;
    this.closed = true;
    this.workletActive = false;
    this.dispose();
  }
  requestWorker(command) {
    const client = this.workerClient;
    if (!client || this.closed) {
      return Promise.reject(this.failure ?? new Error("FLAC worker is unavailable"));
    }
    return client.request(command);
  }
  fail(cause) {
    if (this.closed) {
      return;
    }
    this.failure = cause;
    this.close(cause);
    this.options.onError(cause);
  }
  close(error) {
    this.closed = true;
    this.workletActive = false;
    this.pump.close(error);
    this.workerClient?.rejectPending(error);
    const flushing = this.flushWaiter;
    this.flushWaiter = undefined;
    flushing?.reject(error);
    this.writer.abort();
    this.dispose();
  }
  dispose() {
    this.options.channel.removeEventListener("error", this.onChannelError);
    this.options.channel.removeEventListener("close", this.onChannelClose);
    if (this.node) {
      this.node.port.onmessage = null;
      this.node.removeEventListener("processorerror", this.onProcessorError);
      try {
        this.node.disconnect();
      } catch {}
      this.node.port.close();
      this.node = undefined;
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {}
      this.source = undefined;
    }
    if (this.workerClient) {
      this.workerClient.close(this.failure ?? new Error("FLAC capture disposed"));
      this.workerClient = undefined;
    }
    stopTracks(this.options.stream);
    const activeContext = this.context;
    this.context = undefined;
    if (activeContext && activeContext.state !== "closed") {
      try {
        activeContext.close().catch(() => {
          return;
        });
      } catch {}
    }
  }
}
function createFlacCapture(options) {
  return new FlacCapture(options);
}
function defaultContextFactory() {
  const scope = globalThis;
  const Context = globalThis.AudioContext ?? scope.webkitAudioContext;
  if (!Context) {
    throw new Error("AudioContext is unavailable");
  }
  return new Context({ sampleRate: OUTPUT_SAMPLE_RATE });
}
function defaultWorkerFactory() {
  return new Worker("/flac-worker.js");
}

// src/server/frontend/tune-opus.ts
function tuneOpus(sdp, profile = "20-280") {
  const lines = sdp.split(/\r\n|\n/);
  const opusPts = new Set;
  for (const line of lines) {
    const rtp = line.match(/^a=rtpmap:(\d+) opus\/48000/i);
    if (rtp?.[1]) {
      opusPts.add(rtp[1]);
    }
  }
  const fmtp = opusFmtpForProfile(profile, true);
  const { frameMs } = LATENCY_PROFILES[profile];
  const out = [];
  for (const line of lines) {
    if (/^a=ptime:/i.test(line)) {
      continue;
    }
    const existingFmtp = line.match(/^a=fmtp:(\d+)(?:\s|$)/i);
    if (existingFmtp?.[1] && opusPts.has(existingFmtp[1])) {
      continue;
    }
    const rtp = line.match(/^a=rtpmap:(\d+) opus\/48000/i);
    if (rtp) {
      const pt = rtp[1];
      out.push(`a=rtpmap:${pt} opus/48000/2`);
      out.push(`a=fmtp:${pt} ${fmtp}`);
      out.push(`a=ptime:${frameMs}`);
      continue;
    }
    out.push(line);
  }
  return out.join(`\r
`);
}

// src/server/frontend/browser-peer.ts
class BrowserCastPeer {
  options;
  constructor(options) {
    this.options = options;
  }
  async gatherOffer() {
    const { peer, codec, timers } = this.options;
    const offer = await peer.createOffer();
    const sdp = codec === "opus" ? tuneOpus(offer.sdp ?? "", this.options.opusProfile) : offer.sdp ?? "";
    await peer.setLocalDescription({ type: "offer", sdp });
    await waitIce(peer, timers);
    if (codec === "flac") {
      await this.options.prepareCapture?.();
    }
    const localSdp = peer.localDescription?.sdp;
    if (!localSdp) {
      throw new Error("missing local offer");
    }
    return localSdp;
  }
  setAnswer(sdp) {
    return this.options.peer.setRemoteDescription({ type: "answer", sdp });
  }
  async waitConnected(timeoutMs) {
    await waitConnected(this.options.peer, timeoutMs, this.options.timers);
    if (this.options.channel) {
      await waitDataChannelOpen(this.options.channel, timeoutMs);
    }
  }
  stopSending() {
    if (this.options.codec === "opus") {
      stopTracks(this.options.stream);
    }
  }
  close() {
    this.options.close();
  }
}
async function limitBrowserBitrate(peer) {
  const sender = peer.getSenders()[0];
  if (!sender?.getParameters || !sender.setParameters) {
    return;
  }
  try {
    const params = sender.getParameters();
    const encodings = params.encodings?.length ? params.encodings : [{}];
    const first = encodings[0] ?? {};
    first.maxBitrate = 128000;
    encodings[0] = first;
    params.encodings = encodings;
    await sender.setParameters(params);
  } catch {
    return;
  }
}
function waitIce(peer, timers) {
  function closed() {
    return peer.connectionState === "closed" || peer.signalingState === "closed";
  }
  if (peer.iceGatheringState === "complete" || closed()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let completed = false;
    const timer = timers.setTimeout(done, ICE_GATHER_TIMEOUT_MS);
    function done() {
      if (completed) {
        return;
      }
      completed = true;
      timers.clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange", onState);
      peer.removeEventListener("icecandidate", onCand);
      peer.removeEventListener("connectionstatechange", onConn);
      peer.removeEventListener("signalingstatechange", onSignal);
      resolve();
    }
    function onState() {
      if (peer.iceGatheringState === "complete") {
        done();
      }
    }
    function onCand(event) {
      if (!event?.candidate) {
        done();
      }
    }
    function onConn() {
      if (closed()) {
        done();
      }
    }
    function onSignal() {
      if (closed()) {
        done();
      }
    }
    peer.addEventListener("icegatheringstatechange", onState);
    peer.addEventListener("icecandidate", onCand);
    peer.addEventListener("connectionstatechange", onConn);
    peer.addEventListener("signalingstatechange", onSignal);
    if (peer.iceGatheringState === "complete" || closed()) {
      done();
    }
  });
}
function waitConnected(peer, timeoutMs, timers) {
  if (peer.connectionState === "connected" || peer.connectionState === "completed") {
    return Promise.resolve();
  }
  if (peer.connectionState === "failed" || peer.connectionState === "closed") {
    return Promise.reject(new Error(peer.connectionState));
  }
  return new Promise((resolve, reject) => {
    const timer = timers.setTimeout(() => {
      peer.removeEventListener("connectionstatechange", onState);
      reject(new Error("timeout"));
    }, timeoutMs);
    function onState() {
      if (peer.connectionState === "connected" || peer.connectionState === "completed") {
        timers.clearTimeout(timer);
        peer.removeEventListener("connectionstatechange", onState);
        resolve();
      } else if (peer.connectionState === "failed" || peer.connectionState === "closed") {
        timers.clearTimeout(timer);
        peer.removeEventListener("connectionstatechange", onState);
        reject(new Error(peer.connectionState));
      }
    }
    peer.addEventListener("connectionstatechange", onState);
  });
}

// src/server/frontend/cast.ts
class BrowserCastController {
  PeerConnection;
  timers;
  captureFactory;
  onError;
  sessions = new Map;
  latest = null;
  constructor(options) {
    this.PeerConnection = options.PeerConnection;
    this.timers = options.timers;
    this.captureFactory = options.createFlacCapture ?? createFlacCapture;
    this.onError = options.onError;
  }
  get state() {
    return this.latest?.session.state ?? "idle";
  }
  get peer() {
    return this.latest?.peer ?? null;
  }
  async start(input) {
    const codec = input.codec ?? "opus";
    const current = new this.PeerConnection({ iceServers: [] });
    let context;
    let channel;
    try {
      if (codec === "flac") {
        if (!current.createDataChannel) {
          throw new Error("DataChannel is unavailable");
        }
        channel = current.createDataChannel(FLAC_CHANNEL_LABEL, {
          ordered: true,
          protocol: FLAC_CHANNEL_PROTOCOL
        });
      } else {
        current.addTransceiver(input.track, { direction: "sendonly", streams: [input.stream] });
      }
      let capture;
      const next = createCastSession({
        peer: new BrowserCastPeer({
          peer: current,
          codec,
          opusProfile: input.opusProfile,
          stream: input.stream,
          channel,
          timers: this.timers,
          prepareCapture: () => capture?.prepare(),
          close: () => {
            if (context) {
              this.closeContext(context);
            } else {
              stopTracks(input.stream);
              channel?.close();
              current.close();
            }
          }
        }),
        sender: {
          get open() {
            return input.socket.readyState === 1;
          },
          send(message) {
            input.socket.send(serializeMessage(message));
          }
        },
        timers: this.timers,
        codec,
        opusProfile: input.opusProfile
      });
      if (channel) {
        capture = this.captureFactory({
          stream: input.stream,
          channel,
          onError: (error) => {
            if (context) {
              this.captureFailed(context, error);
            }
          }
        });
      }
      context = {
        peer: current,
        session: next,
        stream: input.stream,
        channel,
        capture,
        closed: false,
        abortRequested: false
      };
      this.sessions.set(sessionKey(next), context);
      this.latest = context;
      if (codec === "opus") {
        await limitBrowserBitrate(current);
      }
      if (context.closed) {
        if (context.abortRequested) {
          return;
        }
        throw new Error("cast ended");
      }
      await next.start();
      if (context.closed) {
        if (context.abortRequested) {
          return;
        }
        throw new Error("cast ended");
      }
      if (codec === "flac") {
        await capture?.start();
      }
      if (context.closed) {
        if (context.abortRequested) {
          return;
        }
        throw new Error("cast ended");
      }
    } catch (err) {
      if (context) {
        if (!context.closed) {
          context.session.abort();
          this.closeContext(context);
        }
        if (context.abortRequested) {
          return;
        }
      } else {
        stopTracks(input.stream);
        try {
          channel?.close();
        } catch {}
        current.close();
      }
      throw err;
    }
  }
  async stop() {
    let context = this.latest && !this.latest.closed ? this.latest : undefined;
    if (!context) {
      context = [...this.sessions.values()].at(-1);
    }
    if (!context || context.closed || context.session.state === "done") {
      return;
    }
    if (context.finishPromise) {
      return context.finishPromise;
    }
    if (context.session.state !== "casting") {
      this.abortContext(context);
      return;
    }
    const active = context;
    active.finishPromise = active.session.codec === "flac" ? active.session.finish({
      finalize: () => {
        if (!active.capture) {
          throw new Error("missing FLAC capture");
        }
        return active.capture.finish();
      }
    }) : active.session.finish({ hold: true });
    return active.finishPromise;
  }
  abort() {
    for (const context of [...this.sessions.values()]) {
      this.abortContext(context);
    }
    if (this.latest) {
      this.abortContext(this.latest);
    }
  }
  onMessage(frame) {
    const message = narrowServerMessage(frame);
    if (!message) {
      return;
    }
    if (message.type === "error" && message.sessionId === undefined) {
      for (const context of [...this.sessions.values()]) {
        this.deliver(context, message);
      }
      return;
    }
    const key = messageKey(message);
    if (!key) {
      return;
    }
    const context = this.sessions.get(key);
    if (context) {
      this.deliver(context, message);
    }
  }
  onSocketClose() {
    this.abort();
  }
  closeContext(context) {
    if (context.closed) {
      return;
    }
    context.closed = true;
    this.sessions.delete(sessionKey(context.session));
    try {
      context.capture?.abort();
    } catch {}
    stopTracks(context.stream);
    try {
      context.channel?.close();
    } catch {}
    context.peer.close();
  }
  abortContext(context) {
    if (context.closed) {
      return;
    }
    context.abortRequested = true;
    context.session.abort();
    this.closeContext(context);
  }
  captureFailed(context, error) {
    if (context.closed) {
      return;
    }
    const wasCasting = context.session.state === "casting";
    context.session.abort();
    this.closeContext(context);
    if (wasCasting && this.latest === context) {
      this.onError?.(error);
    }
  }
  deliver(context, message) {
    if (context.closed) {
      return;
    }
    const previousState = context.session.state;
    context.session.onMessage(message);
    if (context.session.state !== "done") {
      return;
    }
    this.closeContext(context);
    if (this.latest === context && previousState === "casting") {
      const text = message.type === "replaced" ? "replaced" : message.type === "error" ? message.message || message.code : "cast ended";
      const error = new Error(text);
      if (message.type === "error") {
        Object.assign(error, {
          code: message.code,
          ...message.profile ? { profile: message.profile } : {}
        });
      }
      this.onError?.(error);
    }
  }
}
function createBrowserCast(options) {
  return new BrowserCastController(options);
}
function narrowServerMessage(frame) {
  if (!frame || typeof frame !== "object" || typeof frame.type !== "string") {
    return null;
  }
  const type = frame.type;
  if (type !== "error" && type !== "answer" && type !== "active" && type !== "finished" && type !== "replaced") {
    return null;
  }
  try {
    return parseMessageValue(frame);
  } catch {
    return null;
  }
}
function messageKey(message) {
  if ("sessionId" in message && "offerId" in message && typeof message.sessionId === "string" && typeof message.offerId === "string") {
    return `${message.sessionId}/${message.offerId}`;
  }
  return null;
}
function sessionKey(session) {
  return `${session.sessionId}/${session.offerId}`;
}

// src/server/frontend/page-socket.ts
var BROWSER_OPUS_FRAME_SIZES = [20, 10];

class BrowserSignalingConnection {
  options;
  timers;
  socket = null;
  opening = null;
  socketReady = false;
  codecs = [];
  profile;
  warnings = new Set;
  constructor(options) {
    this.options = options;
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id)
    };
  }
  get acceptedCodecs() {
    return [...this.codecs];
  }
  get opusProfile() {
    return this.profile;
  }
  get isOpen() {
    return this.socket?.readyState === WebSocket.OPEN;
  }
  open() {
    if (this.socket && this.socket.readyState === WebSocket.OPEN && this.socketReady) {
      return Promise.resolve(this.socket);
    }
    if (this.socket && (this.socket.readyState === WebSocket.CONNECTING || this.socket.readyState === WebSocket.OPEN) && this.opening) {
      return this.opening;
    }
    this.options.onConnecting();
    const next = new WebSocket(this.options.url);
    this.socket = next;
    this.socketReady = false;
    this.codecs = [];
    this.profile = undefined;
    let settled = false;
    let terminated = false;
    let closeNotified = false;
    let timer;
    let resolvePending;
    let rejectPending;
    const pending = new Promise((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    this.opening = pending;
    const cleanup = () => {
      if (timer !== undefined) {
        this.timers.clearTimeout(timer);
        timer = undefined;
      }
      next.removeEventListener("open", onOpen);
      next.removeEventListener("message", onMessage);
      next.removeEventListener("close", onClose);
    };
    const notifyClose = (error) => {
      if (closeNotified) {
        return;
      }
      closeNotified = true;
      if (this.socket === next) {
        this.socket = null;
        this.socketReady = false;
        this.options.onClose(error);
      }
    };
    const fail = (error, closeSocket) => {
      if (settled) {
        return;
      }
      settled = true;
      terminated = true;
      cleanup();
      if (this.opening === pending) {
        this.opening = null;
      }
      rejectPending(error);
      if (closeSocket) {
        next.close();
      }
      notifyClose(error);
    };
    const succeed = () => {
      if (settled || terminated || this.socket !== next) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        this.timers.clearTimeout(timer);
        timer = undefined;
      }
      if (this.opening === pending) {
        this.opening = null;
      }
      next.removeEventListener("open", onOpen);
      try {
        this.options.onReady();
      } finally {
        resolvePending(next);
      }
    };
    const onOpen = () => {
      if (settled || terminated || this.socket !== next) {
        return;
      }
      try {
        next.send(serializeMessage({
          v: 1,
          type: "hello",
          capabilities: {
            codecs: ["opus", "flac"],
            opus: { frameSizes: [...BROWSER_OPUS_FRAME_SIZES], features: ["nack", "fec"] }
          },
          ...this.options.authToken ? { token: this.options.authToken } : {}
        }));
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)), true);
      }
    };
    const onMessage = (event) => {
      if (terminated || this.socket !== next) {
        return;
      }
      let frame;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object" || typeof frame.type !== "string") {
        return;
      }
      const message = frame;
      if (!this.socketReady) {
        if (message.type === "ready") {
          try {
            const ready = parseMessageValue(frame);
            if (ready.type !== "ready" || ready.maxMessageBytes !== MAX_MESSAGE_BYTES) {
              throw new Error("invalid ready");
            }
            this.codecs = [...ready.capabilities.codecs];
            this.profile = ready.capabilities.opus?.profile;
            this.socketReady = true;
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)), true);
            return;
          }
          succeed();
        } else if (message.type === "error") {
          const error = Object.assign(new Error(String(message.message || message.code || "error")), {
            ...typeof message.code === "string" ? { code: message.code } : {},
            ...isLatencyProfileName(message.profile) ? { profile: message.profile } : {}
          });
          fail(error, true);
        }
        return;
      }
      if (message.type === "ready") {
        return;
      }
      this.parseFrame(frame);
    };
    const onClose = () => {
      if (terminated) {
        return;
      }
      terminated = true;
      const shouldReject = !settled;
      settled = true;
      cleanup();
      if (this.opening === pending) {
        this.opening = null;
      }
      if (shouldReject) {
        rejectPending(new Error("socket closed"));
      }
      notifyClose();
    };
    next.addEventListener("open", onOpen);
    next.addEventListener("message", onMessage);
    next.addEventListener("close", onClose);
    timer = this.timers.setTimeout(() => fail(new Error("connect timeout"), true), CONNECT_TIMEOUT_MS);
    return pending;
  }
  parseFrame(frame) {
    let message;
    try {
      message = parseServerMessageValue(frame);
    } catch (error) {
      this.warn(error);
      return;
    }
    if (message) {
      this.options.onFrame(message);
    }
  }
  warn(error) {
    const code = error instanceof SignalError ? error.code : "invalid_message";
    if (this.warnings.has(code)) {
      return;
    }
    this.warnings.add(code);
    console.error(error instanceof SignalError && error.message ? error.message : code);
  }
  sendVolume(level, seq) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN || !this.socketReady) {
      return;
    }
    const message = { v: 1, type: "volume", level, seq };
    this.socket.send(serializeMessage(message));
  }
}

// src/server/frontend/cast-flow.ts
var noSystemAudioHint = "No system audio: enable Stereo Mix or install a loopback device";
function describeFailure(failure) {
  if (failure.micDenied) {
    return "microphone access blocked — allow it to detect Stereo Mix/loopback inputs";
  }
  if (failure.failedLabel) {
    return `could not open "${failure.failedLabel}" — enable it in Sound settings > Recording`;
  }
  return `audio inputs: ${failure.inputs.join(", ") || "none"}`;
}
function unsupportedOpusFrame(profile) {
  if (!isLatencyProfileName(profile)) {
    return;
  }
  const frameMs = opusFrameMs(profile);
  return BROWSER_OPUS_FRAME_SIZES.includes(frameMs) ? undefined : `${frameMs} ms opus frame not supported`;
}
function opusErrorStatus(error, profile) {
  if (!error || typeof error !== "object") {
    return;
  }
  const value = error;
  if (value.code === "unsupported_profile") {
    return unsupportedOpusFrame(value.profile ?? profile);
  }
  if (value.code === "invalid_media") {
    const failedProfile = profile ?? value.profile;
    if (!isLatencyProfileName(failedProfile)) {
      return;
    }
    const frameMs = opusFrameMs(failedProfile);
    return frameMs === 10 || frameMs === 5 ? `${frameMs} ms opus frame not supported` : undefined;
  }
  return;
}

class CastFlow {
  options;
  stream = null;
  mic = null;
  castingFlag = false;
  startingFlag = false;
  castGen = 0;
  constructor(options) {
    this.options = options;
  }
  get casting() {
    return this.castingFlag;
  }
  get starting() {
    return this.startingFlag;
  }
  release() {
    this.castingFlag = false;
    this.options.codecSelect.disabled = false;
    this.stopOwnedTracks();
  }
  async stop(sendEos, label) {
    const wasCasting = this.castingFlag;
    let status = label;
    const cast = this.options.castButton;
    const codec = this.options.codecSelect;
    this.castGen += 1;
    this.castingFlag = false;
    cast.disabled = true;
    codec.disabled = true;
    if (!this.startingFlag) {
      cast.textContent = label || "Cast";
    } else if (label) {
      cast.textContent = label;
    }
    try {
      if (sendEos && wasCasting) {
        await this.options.pageCast.stop();
      } else {
        this.options.pageCast.abort();
      }
    } catch (err) {
      console.error(err);
      status ??= (err instanceof Error ? err.message : "Cast").slice(0, CAST_LABEL_MAX);
    } finally {
      this.stopOwnedTracks();
      cast.disabled = false;
      codec.disabled = false;
    }
    if (status && status !== "Cast") {
      this.options.showStatus(status, "idle");
    } else if (this.options.signaling.isOpen) {
      this.options.showReadyStatus();
    } else {
      this.options.showStatus("Disconnected", "idle");
    }
  }
  async startFlow() {
    const cast = this.options.castButton;
    const codec = this.options.codecSelect;
    const { signaling, pageCast } = this.options;
    if (this.castingFlag || this.startingFlag) {
      await this.stop(true);
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia && !navigator.mediaDevices.getDisplayMedia) {
      cast.textContent = "not supported";
      this.options.showStatus("not supported", "idle");
      return;
    }
    this.startingFlag = true;
    codec.disabled = true;
    cast.textContent = "Stop";
    this.options.showStatus("Connecting", "loading");
    const selectedCodec = codec.value === "flac" ? "flac" : "opus";
    const gen = ++this.castGen;
    let ownedStream = null;
    let ownedMic = null;
    try {
      const owned = await acquireCastAudio(() => gen === this.castGen);
      if (owned?.kind === "mic") {
        ownedMic = owned.media;
      } else if (owned?.kind === "stream") {
        ownedStream = owned.media;
      }
      const failure = owned && owned.kind === "none" ? owned : undefined;
      if (gen !== this.castGen) {
        stopTracks(ownedStream);
        stopTracks(ownedMic);
        return;
      }
      const media = ownedMic || ownedStream;
      const audioTrack = media?.getAudioTracks()[0];
      if (!audioTrack || !media) {
        stopTracks(ownedStream);
        stopTracks(ownedMic);
        if (gen === this.castGen) {
          if (failure) {
            this.options.reportLine(describeFailure(failure));
          }
          this.options.reportLine(noSystemAudioHint);
          await this.stop(false, "no system audio");
        }
        return;
      }
      if (ownedMic) {
        this.mic = ownedMic;
      } else {
        this.stream = ownedStream;
      }
      audioTrack.contentHint = "music";
      audioTrack.addEventListener("ended", () => {
        if (gen !== this.castGen) {
          return;
        }
        this.stop(true);
      });
      const live = await signaling.open();
      const unsupported = selectedCodec === "opus" ? unsupportedOpusFrame(signaling.opusProfile) : undefined;
      if (unsupported) {
        throw Object.assign(new Error(unsupported), { code: "unsupported_profile", profile: signaling.opusProfile });
      }
      if (!signaling.acceptedCodecs.includes(selectedCodec)) {
        throw new Error(`codec not accepted: ${selectedCodec}`);
      }
      if (gen !== this.castGen) {
        stopTracks(media);
        return;
      }
      await pageCast.start({ track: audioTrack, stream: media, socket: live, codec: selectedCodec, opusProfile: signaling.opusProfile });
      if (gen !== this.castGen) {
        pageCast.abort();
        return;
      }
      this.castingFlag = true;
      cast.textContent = "Stop";
      this.options.showStatus("Cast", "active");
    } catch (err) {
      console.error(err);
      if (gen !== this.castGen) {
        pageCast.abort();
        return;
      }
      const message = opusErrorStatus(err, selectedCodec === "opus" ? signaling.opusProfile : undefined) ?? (err instanceof Error ? err.message : "Cast");
      await this.stop(false, message.slice(0, CAST_LABEL_MAX));
    } finally {
      this.startingFlag = false;
      if (!this.castingFlag && cast.textContent === "Stop") {
        cast.textContent = "Cast";
      }
    }
  }
  stopOwnedTracks() {
    stopTracks(this.stream);
    this.stream = null;
    stopTracks(this.mic);
    this.mic = null;
  }
}

// src/server/frontend/volume-sync.ts
class VolumeSync {
  options;
  timer;
  lastRevision = -1;
  nextSeq = 1;
  lastSentSeq = 0;
  pendingLocal;
  pendingRemote;
  constructor(options) {
    this.options = options;
  }
  reset() {
    this.clearTimer();
    this.lastRevision = -1;
    this.nextSeq = 1;
    this.lastSentSeq = 0;
    this.pendingLocal = undefined;
    this.pendingRemote = undefined;
  }
  handleRemote(message) {
    if (!isVolumeLevel(message.level) || !isVolumeRevision(message.revision)) {
      return;
    }
    if (message.ack !== undefined && !isVolumeSeq(message.ack)) {
      return;
    }
    const { level, revision, ack } = message;
    const newer = revision > this.lastRevision;
    if (newer) {
      this.lastRevision = revision;
    }
    if (ack !== undefined) {
      if (!this.pendingLocal || ack !== this.pendingLocal.seq) {
        return;
      }
      this.pendingLocal = undefined;
      this.clearTimer();
      const remote = this.pendingRemote;
      this.pendingRemote = undefined;
      if (remote && remote.revision > revision) {
        this.options.onChange(remote.level);
      } else if (newer) {
        this.options.onChange(level);
      }
      return;
    }
    if (!newer) {
      return;
    }
    if (this.pendingLocal) {
      this.pendingRemote = { level, revision };
      return;
    }
    this.pendingRemote = undefined;
    this.options.onChange(level);
  }
  enqueue(level) {
    if (!isVolumeLevel(level)) {
      return;
    }
    this.pendingLocal = { level, seq: this.nextSeq };
    this.nextSeq += 1;
    this.pendingRemote = undefined;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.send();
    }, VOLUME_DEBOUNCE_MS);
  }
  flush() {
    this.clearTimer();
    this.send();
  }
  clearTimer() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
  send() {
    const pending = this.pendingLocal;
    if (this.options.isDisabled() || !pending || pending.seq <= this.lastSentSeq || !isVolumeLevel(pending.level)) {
      return;
    }
    this.options.sendVolume(pending.level, pending.seq);
    this.lastSentSeq = pending.seq;
  }
}

// src/server/frontend/index.ts
function bindPage(doc) {
  const log = requireElement(doc, "log");
  const level = requireElement(doc, "level");
  const set = requireElement(doc, "set");
  const statusLabel = requireElement(doc, "status");
  const statusLoading = requireElement(doc, "status-loading");
  const statusProgress = requireElement(doc, "status-progress");
  const cast = requireElement(doc, "cast");
  const codec = requireElement(doc, "codec");
  const scheme = location.protocol === "https:" ? "wss://" : "ws://";
  const signalingUrl = `${scheme}${location.host}/ws`;
  const pageUrl = new URL(location.href);
  const authToken = pageUrl.searchParams.get("token") ?? undefined;
  if (authToken) {
    pageUrl.searchParams.delete("token");
    history.replaceState(null, "", `${pageUrl.pathname}${pageUrl.search}${pageUrl.hash}`);
  }
  const pageCast = createBrowserCast({
    PeerConnection: RTCPeerConnection,
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id)
    },
    onError(error) {
      console.error(error);
      castFlow.stop(false, (opusErrorStatus(error, codec.value === "flac" ? undefined : signaling.opusProfile) ?? (error.message || "Cast")).slice(0, CAST_LABEL_MAX));
    }
  });
  let dragging = false;
  const volumeSync = new VolumeSync({
    isDisabled: () => set.disabled,
    sendVolume: (level, seq) => signaling.sendVolume(level, seq),
    onChange: showLevel
  });
  const signaling = new BrowserSignalingConnection({
    url: signalingUrl,
    authToken,
    onConnecting: () => {
      volumeSync.reset();
      showStatus("Connecting", "loading");
    },
    onReady: () => {
      if (!castFlow.casting && !castFlow.starting) {
        showReadyStatus();
      }
    },
    onClose: (error) => {
      volumeSync.reset();
      castFlow.release();
      pageCast.onSocketClose();
      showStatus(opusErrorStatus(error, codec.value === "flac" ? undefined : signaling.opusProfile) ?? "Disconnected", "idle");
    },
    onFrame: (frame) => onSocketFrame(frame)
  });
  const castFlow = new CastFlow({
    pageCast,
    signaling,
    castButton: cast,
    codecSelect: codec,
    showStatus,
    showReadyStatus,
    reportLine: prependClientLine
  });
  function showStatus(label, mode) {
    statusLabel.textContent = label;
    const loading = mode === "loading";
    statusLoading.classList.toggle("hidden", !loading);
    if (loading) {
      statusProgress.removeAttribute("value");
    } else if (mode === "active") {
      statusProgress.value = 100;
    } else {
      statusProgress.value = 0;
    }
  }
  function showReadyStatus() {
    const unsupported = codec.value === "flac" ? undefined : unsupportedOpusFrame(signaling.opusProfile);
    showStatus(unsupported ?? "Ready", "idle");
  }
  function showLevel(next) {
    level.textContent = String(next);
    set.disabled = false;
    if (!dragging) {
      set.value = String(next);
    }
  }
  function renderLines(lines) {
    log.textContent = lines.slice().reverse().slice(0, STATUS_MAX_LINES).join(`
`);
  }
  function prependLine(text) {
    const lines = log.textContent ? log.textContent.split(`
`) : [];
    lines.unshift(text);
    log.textContent = lines.slice(0, STATUS_MAX_LINES).join(`
`);
  }
  let lastClientLine = "";
  function prependClientLine(text) {
    if (text === lastClientLine) {
      return;
    }
    lastClientLine = text;
    prependLine(`${new Date().toTimeString().slice(0, STATUS_TIME_CHARS)} ${text}`);
  }
  function onSocketFrame(message) {
    if (message.type === "ready") {
      return;
    }
    if (message.type === "snapshot") {
      renderLines(message.lines);
      volumeSync.handleRemote(message);
      pageCast.onMessage(message);
      return;
    }
    if (message.type === "line") {
      prependLine(message.text);
      pageCast.onMessage(message);
      return;
    }
    if (message.type === "volume") {
      volumeSync.handleRemote(message);
      pageCast.onMessage(message);
      return;
    }
    if (message.type === "error") {
      console.error(String(message.message || "error"));
    }
    pageCast.onMessage(message);
  }
  signaling.open().catch(() => {
    return;
  });
  cast.addEventListener("click", () => castFlow.startFlow());
  codec.addEventListener("change", () => {
    if (!castFlow.casting && !castFlow.starting && signaling.isOpen) {
      showReadyStatus();
    }
  });
  set.addEventListener("pointerdown", () => {
    dragging = true;
  });
  set.addEventListener("pointerup", () => {
    dragging = false;
  });
  set.addEventListener("input", () => {
    const next = Number(set.value);
    if (set.disabled || !isVolumeLevel(next)) {
      return;
    }
    showLevel(next);
    volumeSync.enqueue(next);
  });
  set.addEventListener("change", () => {
    dragging = false;
    volumeSync.flush();
  });
}
function requireElement(doc, id) {
  const el = doc.getElementById(id);
  if (!el) {
    throw new Error(`missing ${id}`);
  }
  return el;
}
export {
  bindPage,
  createBrowserCast,
  createCastSession,
  opusErrorStatus,
  unsupportedOpusFrame
};

"use strict";

/*
 * Pure-JavaScript MPEG-TS (H.264/AVC + ADTS AAC) to faststart MP4 (ISO BMFF) remuxer.
 * Runs completely locally in the browser with zero external binaries or network calls.
 */
(function () {
    const MP4_TIMESCALE = 90000;
    const AAC_SAMPLE_RATES = [
        96000, 88200, 64000, 48000, 44100, 32000,
        24000, 22050, 16000, 12000, 11025, 8000, 7350
    ];

    function u16(b, o) {
        return (b[o] << 8) | b[o + 1];
    }

    function u32(b, o) {
        return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
    }

    function writeU16(b, o, v) {
        b[o] = (v >>> 8) & 0xff;
        b[o + 1] = v & 0xff;
    }

    function writeU32(b, o, v) {
        b[o] = (v >>> 24) & 0xff;
        b[o + 1] = (v >>> 16) & 0xff;
        b[o + 2] = (v >>> 8) & 0xff;
        b[o + 3] = v & 0xff;
    }

    function writeI32(b, o, v) {
        writeU32(b, o, v | 0);
    }

    function writeU64(b, o, v) {
        const hi = Math.floor(v / 4294967296);
        const lo = v >>> 0;
        writeU32(b, o, hi);
        writeU32(b, o + 4, lo);
    }

    function strBytes(s) {
        const out = new Uint8Array(s.length);
        for (let i = 0; i < s.length; ++i) {
            out[i] = s.charCodeAt(i) & 0xff;
        }
        return out;
    }

    function concatArrays(parts) {
        let total = 0;
        for (let i = 0; i < parts.length; ++i) {
            total += parts[i].byteLength;
        }
        const out = new Uint8Array(total);
        let pos = 0;
        for (let i = 0; i < parts.length; ++i) {
            out.set(parts[i], pos);
            pos += parts[i].byteLength;
        }
        return out;
    }

    function box(type, ...children) {
        let size = 8;
        for (let i = 0; i < children.length; ++i) {
            size += children[i].byteLength;
        }
        const out = new Uint8Array(size);
        writeU32(out, 0, size);
        out[4] = type.charCodeAt(0);
        out[5] = type.charCodeAt(1);
        out[6] = type.charCodeAt(2);
        out[7] = type.charCodeAt(3);
        let pos = 8;
        for (let i = 0; i < children.length; ++i) {
            out.set(children[i], pos);
            pos += children[i].byteLength;
        }
        return out;
    }

    function fullBox(type, version, flags, ...children) {
        const header = new Uint8Array(4);
        header[0] = version & 0xff;
        header[1] = (flags >>> 16) & 0xff;
        header[2] = (flags >>> 8) & 0xff;
        header[3] = flags & 0xff;
        return box(type, header, ...children);
    }

    // ---- Exp-Golomb SPS parser to extract video width & height ----
    function parseSpsDimensions(sps) {
        // Remove emulation prevention bytes (0x00 0x00 0x03 -> 0x00 0x00)
        const rbsp = [];
        for (let i = 1; i < sps.length; ++i) {
            if (i >= 2 && sps[i] === 0x03 && sps[i - 1] === 0x00 && sps[i - 2] === 0x00) {
                continue;
            }
            rbsp.push(sps[i]);
        }
        let bitPos = 0;
        const readBit = () => {
            const byteIdx = bitPos >> 3;
            if (byteIdx >= rbsp.length) {
                return 0;
            }
            const bit = (rbsp[byteIdx] >> (7 - (bitPos & 7))) & 1;
            bitPos++;
            return bit;
        };
        const readBits = (n) => {
            let v = 0;
            for (let i = 0; i < n; ++i) {
                v = (v << 1) | readBit();
            }
            return v;
        };
        const readUE = () => {
            let zeros = 0;
            while (bitPos < rbsp.length * 8 && readBit() === 0) {
                zeros++;
            }
            return ((1 << zeros) - 1) + readBits(zeros);
        };
        const readSE = () => {
            const v = readUE();
            return (v & 1) ? ((v + 1) >> 1) : -(v >> 1);
        };

        try {
            const profileIdc = readBits(8);
            readBits(16); // constraints + level_idc
            readUE(); // seq_parameter_set_id
            if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134].includes(profileIdc)) {
                const chromaFormatIdc = readUE();
                if (chromaFormatIdc === 3) {
                    readBit();
                }
                readUE();
                readUE();
                readBit();
                if (readBit()) {
                    const count = chromaFormatIdc !== 3 ? 8 : 12;
                    for (let i = 0; i < count; ++i) {
                        if (readBit()) {
                            const sizeOfList = i < 6 ? 16 : 64;
                            let lastScale = 8;
                            let nextScale = 8;
                            for (let j = 0; j < sizeOfList; ++j) {
                                if (nextScale !== 0) {
                                    nextScale = (lastScale + readSE() + 256) % 256;
                                }
                                lastScale = nextScale === 0 ? lastScale : nextScale;
                            }
                        }
                    }
                }
            }
            readUE(); // log2_max_frame_num_minus4
            const picOrderCntType = readUE();
            if (picOrderCntType === 0) {
                readUE();
            } else if (picOrderCntType === 1) {
                readBit();
                readSE();
                readSE();
                const n = readUE();
                for (let i = 0; i < n; ++i) {
                    readSE();
                }
            }
            readUE(); // max_num_ref_frames
            readBit(); // gaps_in_frame_num_value_allowed_flag
            const picWidthInMbsMinus1 = readUE();
            const picHeightInMapUnitsMinus1 = readUE();
            const frameMbsOnlyFlag = readBit();
            if (!frameMbsOnlyFlag) {
                readBit();
            }
            readBit(); // direct_8x8_inference_flag
            let cropLeft = 0, cropRight = 0, cropTop = 0, cropBottom = 0;
            if (readBit()) {
                cropLeft = readUE();
                cropRight = readUE();
                cropTop = readUE();
                cropBottom = readUE();
            }
            const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * 2;
            const height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropTop + cropBottom) * 2;
            if (width > 0 && height > 0) {
                return { width, height };
            }
        } catch (_e) {
            // fallback
        }
        return { width: 1280, height: 720 };
    }

    // ---- Parse 33-bit MPEG-TS PTS/DTS timestamp ----
    function parseTimestamp(buf, offset) {
        const b0 = buf[offset];
        const b1 = buf[offset + 1];
        const b2 = buf[offset + 2];
        const b3 = buf[offset + 3];
        const b4 = buf[offset + 4];
        const hi = ((b0 >> 1) & 0x07) * 1073741824; // << 30
        const mid = (b1 << 22) | ((b2 >> 1) << 15) | (b3 << 7) | (b4 >> 1);
        return hi + (mid >>> 0);
    }

    // ---- Split Annex-B byte stream into NALU slices ----
    function extractNalUnits(data) {
        const units = [];
        const len = data.length;
        let i = 0;
        let start = -1;

        while (i < len) {
            if (i + 2 < len && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
                if (start !== -1 && i > start) {
                    units.push(data.subarray(start, i));
                }
                i += 3;
                start = i;
            } else if (i + 3 < len && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
                if (start !== -1 && i > start) {
                    units.push(data.subarray(start, i));
                }
                i += 4;
                start = i;
            } else {
                i++;
            }
        }
        if (start !== -1 && start < len) {
            units.push(data.subarray(start, len));
        }
        return units;
    }

    function createParser() {
        let pmtPid = -1;
        let videoPid = -1;
        let audioPid = -1;

        const pesBuffers = new Map();
        const videoSamples = [];
        const audioSamples = [];
        let sps = null;
        let pps = null;
        let audioConfig = null;

        const flushPes = (pid, pesChunks) => {
            if (!pesChunks || pesChunks.length === 0) {
                return;
            }
            const data = pesChunks.length === 1 ? pesChunks[0] : concatArrays(pesChunks);
            if (data.length < 9 || data[0] !== 0x00 || data[1] !== 0x00 || data[2] !== 0x01) {
                return;
            }
            const ptsDtsFlags = (data[7] >> 6) & 0x03;
            const headerDataLen = data[8];
            const payloadOffset = 9 + headerDataLen;
            if (payloadOffset >= data.length) {
                return;
            }
            let pts = 0;
            let dts = 0;
            if (ptsDtsFlags === 2 && data.length >= 14) {
                pts = parseTimestamp(data, 9);
                dts = pts;
            } else if (ptsDtsFlags === 3 && data.length >= 19) {
                pts = parseTimestamp(data, 9);
                dts = parseTimestamp(data, 14);
            } else if (pid === videoPid && videoSamples.length > 0) {
                dts = videoSamples[videoSamples.length - 1].dts + 3000;
                pts = dts;
            }
            const payload = data.subarray(payloadOffset);

            if (pid === videoPid) {
                const nalus = extractNalUnits(payload);
                const keepNalus = [];
                let totalAvccLen = 0;
                let isKey = false;
                for (let i = 0; i < nalus.length; ++i) {
                    const nalu = nalus[i];
                    if (nalu.length === 0) {
                        continue;
                    }
                    const naluType = nalu[0] & 0x1f;
                    if (naluType === 7) {
                        if (!sps) {
                            sps = new Uint8Array(nalu);
                        }
                        continue;
                    }
                    if (naluType === 8) {
                        if (!pps) {
                            pps = new Uint8Array(nalu);
                        }
                        continue;
                    }
                    if (naluType === 9) {
                        // AUD (Access Unit Delimiter) not needed in MP4
                        continue;
                    }
                    if (naluType === 5) {
                        isKey = true;
                    }
                    keepNalus.push(nalu);
                    totalAvccLen += 4 + nalu.length;
                }
                if (totalAvccLen > 0) {
                    const avccFrame = new Uint8Array(totalAvccLen);
                    let w = 0;
                    for (let i = 0; i < keepNalus.length; ++i) {
                        const nalu = keepNalus[i];
                        writeU32(avccFrame, w, nalu.length);
                        avccFrame.set(nalu, w + 4);
                        w += 4 + nalu.length;
                    }
                    videoSamples.push({
                        data: avccFrame,
                        pts: pts,
                        dts: dts,
                        isKey: isKey
                    });
                }
            } else if (pid === audioPid) {
                // Parse one or more ADTS AAC frames inside this PES packet
                let pos = 0;
                let frameIdx = 0;
                while (pos + 7 <= payload.length) {
                    if (payload[pos] !== 0xff || (payload[pos + 1] & 0xf0) !== 0xf0) {
                        pos++;
                        continue;
                    }
                    const protectionAbsent = payload[pos + 1] & 0x01;
                    const profile = ((payload[pos + 2] >> 6) & 0x03) + 1;
                    const freqIdx = (payload[pos + 2] >> 2) & 0x0f;
                    const channelCfg = ((payload[pos + 2] & 0x01) << 2) | ((payload[pos + 3] >> 6) & 0x03);
                    const frameLen = ((payload[pos + 3] & 0x03) << 11) | (payload[pos + 4] << 3) | ((payload[pos + 5] >> 5) & 0x07);
                    const adtsHeaderLen = protectionAbsent ? 7 : 9;
                    if (frameLen < adtsHeaderLen || pos + frameLen > payload.length) {
                        break;
                    }
                    const sampleRate = AAC_SAMPLE_RATES[freqIdx] || 44100;
                    if (!audioConfig) {
                        audioConfig = {
                            profile: profile,
                            freqIdx: freqIdx,
                            channelCfg: channelCfg || 2,
                            sampleRate: sampleRate
                        };
                    }
                    const rawAac = new Uint8Array(payload.subarray(pos + adtsHeaderLen, pos + frameLen));
                    const framePts = pts + Math.round((frameIdx * 1024 * MP4_TIMESCALE) / sampleRate);
                    audioSamples.push({
                        data: rawAac,
                        pts: framePts,
                        dts: framePts
                    });
                    pos += frameLen;
                    frameIdx++;
                }
            }
        };

        const parsePat = (payload) => {
            const pointer = payload[0];
            let pos = 1 + pointer;
            if (pos + 8 > payload.length || payload[pos] !== 0x00) {
                return;
            }
            const sectionLen = ((payload[pos + 1] & 0x0f) << 8) | payload[pos + 2];
            const end = Math.min(payload.length, pos + 3 + sectionLen - 4);
            pos += 8;
            while (pos + 4 <= end) {
                const progNum = u16(payload, pos);
                const pid = u16(payload, pos + 2) & 0x1fff;
                if (progNum !== 0) {
                    pmtPid = pid;
                    break;
                }
                pos += 4;
            }
        };

        const parsePmt = (payload) => {
            const pointer = payload[0];
            let pos = 1 + pointer;
            if (pos + 12 > payload.length || payload[pos] !== 0x02) {
                return;
            }
            const sectionLen = ((payload[pos + 1] & 0x0f) << 8) | payload[pos + 2];
            const end = Math.min(payload.length, pos + 3 + sectionLen - 4);
            const progInfoLen = u16(payload, pos + 10) & 0x0fff;
            pos += 12 + progInfoLen;
            while (pos + 5 <= end) {
                const streamType = payload[pos];
                const elemPid = u16(payload, pos + 1) & 0x1fff;
                const esInfoLen = u16(payload, pos + 3) & 0x0fff;
                if (streamType === 0x1b && videoPid === -1) {
                    videoPid = elemPid;
                } else if ((streamType === 0x0f || streamType === 0x11) && audioPid === -1) {
                    audioPid = elemPid;
                }
                pos += 5 + esInfoLen;
            }
        };

        const feed = (chunk) => {
            const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            let i = 0;
            // Align to first 0x47 sync byte
            while (i + 188 <= data.length) {
                if (data[i] !== 0x47) {
                    i++;
                    continue;
                }
                const pusi = (data[i + 1] & 0x40) !== 0;
                const pid = ((data[i + 1] & 0x1f) << 8) | data[i + 2];
                const adaptCtrl = (data[i + 3] >> 4) & 0x03;
                let payloadOffset = i + 4;
                if (adaptCtrl === 2 || adaptCtrl === 3) {
                    const adaptLen = data[payloadOffset];
                    payloadOffset += 1 + adaptLen;
                }
                if ((adaptCtrl === 1 || adaptCtrl === 3) && payloadOffset < i + 188) {
                    const payload = data.subarray(payloadOffset, i + 188);
                    if (pid === 0 && pusi) {
                        parsePat(payload);
                    } else if (pid === pmtPid && pusi) {
                        parsePmt(payload);
                    } else if (pid === videoPid || pid === audioPid) {
                        if (pusi) {
                            if (pesBuffers.has(pid)) {
                                flushPes(pid, pesBuffers.get(pid));
                            }
                            pesBuffers.set(pid, [payload]);
                        } else if (pesBuffers.has(pid)) {
                            pesBuffers.get(pid).push(payload);
                        }
                    }
                }
                i += 188;
            }
        };

        const finish = () => {
            for (const [pid, chunks] of pesBuffers.entries()) {
                flushPes(pid, chunks);
            }
            pesBuffers.clear();

            if (videoSamples.length === 0 || !sps || !pps) {
                return null;
            }

            const dims = parseSpsDimensions(sps);
            const hasAudio = audioSamples.length > 0 && audioConfig !== null;

            // Unwrap 33-bit PTS/DTS wrap-around and normalize base time
            const normalizeTimestamps = (samples) => {
                let wrapOffset = 0;
                let prevDts = samples[0].dts;
                for (let i = 0; i < samples.length; ++i) {
                    let rawDts = samples[i].dts + wrapOffset;
                    if (i > 0 && prevDts - rawDts > 4294967296) {
                        wrapOffset += 8589934592; // 2^33
                        rawDts += 8589934592;
                    }
                    samples[i].dts = rawDts;
                    samples[i].pts = samples[i].pts + wrapOffset;
                    if (samples[i].pts < rawDts - 4294967296) {
                        samples[i].pts += 8589934592;
                    }
                    prevDts = rawDts;
                }
            };

            normalizeTimestamps(videoSamples);
            if (hasAudio) {
                normalizeTimestamps(audioSamples);
            }

            const baseDts = hasAudio
                ? Math.min(videoSamples[0].dts, audioSamples[0].dts)
                : videoSamples[0].dts;

            // Compute video sample durations & CTS offsets
            const videoDurations = new Array(videoSamples.length);
            const videoCts = new Array(videoSamples.length);
            let hasNegativeCts = false;
            let hasNonZeroCts = false;

            // Estimate typical frame duration for last frame
            let defaultVideoDur = 3000;
            if (videoSamples.length > 1) {
                const diff = videoSamples[1].dts - videoSamples[0].dts;
                if (diff > 0 && diff < 90000) {
                    defaultVideoDur = diff;
                }
            }

            let curDts = Math.max(0, videoSamples[0].dts - baseDts);
            for (let i = 0; i < videoSamples.length; ++i) {
                const rawDelta = i + 1 < videoSamples.length
                    ? (videoSamples[i + 1].dts - videoSamples[i].dts)
                    : defaultVideoDur;
                const dur = rawDelta > 0 && rawDelta < 90000 ? rawDelta : defaultVideoDur;
                videoDurations[i] = dur;
                const cts = Math.round(videoSamples[i].pts - videoSamples[i].dts);
                videoCts[i] = cts;
                if (cts !== 0) {
                    hasNonZeroCts = true;
                }
                if (cts < 0) {
                    hasNegativeCts = true;
                }
                curDts += dur;
            }
            const videoTotalDur = curDts;

            let audioSampleRate = 44100;
            let audioTotalDur = 0;
            if (hasAudio) {
                audioSampleRate = audioConfig.sampleRate;
                audioTotalDur = audioSamples.length * 1024;
            }

            const movieDuration = Math.max(
                videoTotalDur,
                hasAudio ? Math.round((audioTotalDur * MP4_TIMESCALE) / audioSampleRate) : 0
            );

            // Calculate total mdat size & chunk layout (group 16 samples per chunk per track)
            const CHUNK_SIZE = 16;
            const buildChunks = (samples) => {
                const chunks = [];
                for (let i = 0; i < samples.length; i += CHUNK_SIZE) {
                    const count = Math.min(CHUNK_SIZE, samples.length - i);
                    const slices = [];
                    let bytes = 0;
                    for (let j = 0; j < count; ++j) {
                        const d = samples[i + j].data;
                        slices.push(d);
                        bytes += d.byteLength;
                    }
                    chunks.push({ count, slices, bytes, offset: 0 });
                }
                return chunks;
            };

            const videoChunks = buildChunks(videoSamples);
            const audioChunks = hasAudio ? buildChunks(audioSamples) : [];

            let totalMdatPayload = 0;
            for (let i = 0; i < videoChunks.length; ++i) {
                totalMdatPayload += videoChunks[i].bytes;
            }
            for (let i = 0; i < audioChunks.length; ++i) {
                totalMdatPayload += audioChunks[i].bytes;
            }

            const use64BitMdat = (totalMdatPayload + 8) > 0xffffffff;
            const mdatHeaderSize = use64BitMdat ? 16 : 8;

            const buildFtyp = () => {
                return box(
                    "ftyp",
                    strBytes("isom"),
                    new Uint8Array([0, 0, 2, 0]),
                    strBytes("isom"),
                    strBytes("iso2"),
                    strBytes("avc1"),
                    strBytes("mp41")
                );
            };

            const buildMvhd = (dur) => {
                const b = new Uint8Array(96);
                writeU32(b, 8, MP4_TIMESCALE);
                writeU32(b, 12, dur);
                writeU32(b, 16, 0x00010000); // rate 1.0
                writeU16(b, 20, 0x0100);     // volume 1.0
                // unity matrix
                writeU32(b, 32, 0x00010000);
                writeU32(b, 48, 0x00010000);
                writeU32(b, 64, 0x40000000);
                writeU32(b, 92, hasAudio ? 3 : 2); // next_track_ID
                return fullBox("mvhd", 0, 0, b);
            };

            const buildTkhd = (trackId, dur, width, height, isAudio) => {
                const b = new Uint8Array(80);
                writeU32(b, 8, trackId);
                writeU32(b, 16, dur);
                if (isAudio) {
                    writeU16(b, 32, 0x0100); // volume 1.0
                }
                // unity matrix
                writeU32(b, 36, 0x00010000);
                writeU32(b, 52, 0x00010000);
                writeU32(b, 68, 0x40000000);
                if (!isAudio) {
                    writeU32(b, 72, (width << 16) >>> 0);
                    writeU32(b, 76, (height << 16) >>> 0);
                }
                return fullBox("tkhd", 0, 3, b); // enabled + in_movie
            };

            const buildMdhd = (timescale, dur) => {
                const b = new Uint8Array(20);
                writeU32(b, 8, timescale);
                writeU32(b, 12, dur);
                writeU16(b, 16, 0x55c4); // 'und'
                return fullBox("mdhd", 0, 0, b);
            };

            const buildHdlr = (handlerType, name) => {
                const b = new Uint8Array(20 + name.length + 1);
                b.set(strBytes(handlerType), 4);
                b.set(strBytes(name), 20);
                return fullBox("hdlr", 0, 0, b);
            };

            const buildDinf = () => {
                const urlBox = fullBox("url ", 0, 1);
                const count = new Uint8Array(4);
                writeU32(count, 0, 1);
                return box("dinf", fullBox("dref", 0, 0, count, urlBox));
            };

            const buildAvc1Stsd = (width, height) => {
                const avccLen = 8 + sps.length + 3 + pps.length;
                const avcc = new Uint8Array(avccLen);
                avcc[0] = 1; // configurationVersion
                avcc[1] = sps[1] || 0x64;
                avcc[2] = sps[2] || 0x00;
                avcc[3] = sps[3] || 0x1f;
                avcc[4] = 0xff; // 4-byte NAL lengthMinusOne = 3
                avcc[5] = 0xe1; // 1 SPS
                writeU16(avcc, 6, sps.length);
                avcc.set(sps, 8);
                let p = 8 + sps.length;
                avcc[p] = 1; // 1 PPS
                writeU16(avcc, p + 1, pps.length);
                avcc.set(pps, p + 3);

                const avc1Body = new Uint8Array(78);
                writeU16(avc1Body, 6, 1); // data_reference_index
                writeU16(avc1Body, 24, width);
                writeU16(avc1Body, 26, height);
                writeU32(avc1Body, 28, 0x00480000); // 72 dpi
                writeU32(avc1Body, 32, 0x00480000);
                writeU16(avc1Body, 40, 1); // frame_count
                writeU16(avc1Body, 74, 24); // depth
                writeU16(avc1Body, 76, 0xffff);

                const avc1 = box("avc1", avc1Body, box("avcC", avcc));
                const cnt = new Uint8Array(4);
                writeU32(cnt, 0, 1);
                return fullBox("stsd", 0, 0, cnt, avc1);
            };

            const buildMp4aStsd = () => {
                const asc = ((audioConfig.profile & 0x1f) << 11) |
                    ((audioConfig.freqIdx & 0x0f) << 7) |
                    ((audioConfig.channelCfg & 0x0f) << 3);
                const esdsData = new Uint8Array([
                    0x03, 25, 0x00, 0x01, 0x00,
                    0x04, 17, 0x40, 0x15, 0x00, 0x00, 0x00,
                    0x00, 0x01, 0xf4, 0x00, // maxBitrate
                    0x00, 0x01, 0xf4, 0x00, // avgBitrate
                    0x05, 2, (asc >>> 8) & 0xff, asc & 0xff,
                    0x06, 1, 0x02
                ]);

                const mp4aBody = new Uint8Array(28);
                writeU16(mp4aBody, 6, 1); // data_reference_index
                writeU16(mp4aBody, 16, audioConfig.channelCfg);
                writeU16(mp4aBody, 18, 16); // sampleSize
                writeU32(mp4aBody, 24, (audioSampleRate << 16) >>> 0);

                const mp4a = box("mp4a", mp4aBody, fullBox("esds", 0, 0, esdsData));
                const cnt = new Uint8Array(4);
                writeU32(cnt, 0, 1);
                return fullBox("stsd", 0, 0, cnt, mp4a);
            };

            const buildStts = (durations) => {
                const runs = [];
                for (let i = 0; i < durations.length; ++i) {
                    const d = durations[i];
                    if (runs.length > 0 && runs[runs.length - 1].delta === d) {
                        runs[runs.length - 1].count++;
                    } else {
                        runs.push({ count: 1, delta: d });
                    }
                }
                const b = new Uint8Array(4 + runs.length * 8);
                writeU32(b, 0, runs.length);
                for (let i = 0; i < runs.length; ++i) {
                    writeU32(b, 4 + i * 8, runs[i].count);
                    writeU32(b, 8 + i * 8, runs[i].delta);
                }
                return fullBox("stts", 0, 0, b);
            };

            const buildCtts = (ctsList) => {
                const runs = [];
                for (let i = 0; i < ctsList.length; ++i) {
                    const v = ctsList[i];
                    if (runs.length > 0 && runs[runs.length - 1].offset === v) {
                        runs[runs.length - 1].count++;
                    } else {
                        runs.push({ count: 1, offset: v });
                    }
                }
                const b = new Uint8Array(4 + runs.length * 8);
                writeU32(b, 0, runs.length);
                for (let i = 0; i < runs.length; ++i) {
                    writeU32(b, 4 + i * 8, runs[i].count);
                    if (hasNegativeCts) {
                        writeI32(b, 8 + i * 8, runs[i].offset);
                    } else {
                        writeU32(b, 8 + i * 8, runs[i].offset);
                    }
                }
                return fullBox("ctts", hasNegativeCts ? 1 : 0, 0, b);
            };

            const buildStss = (samples) => {
                const keys = [];
                for (let i = 0; i < samples.length; ++i) {
                    if (samples[i].isKey) {
                        keys.push(i + 1);
                    }
                }
                if (keys.length === 0) {
                    keys.push(1);
                }
                const b = new Uint8Array(4 + keys.length * 4);
                writeU32(b, 0, keys.length);
                for (let i = 0; i < keys.length; ++i) {
                    writeU32(b, 4 + i * 4, keys[i]);
                }
                return fullBox("stss", 0, 0, b);
            };

            const buildStsc = (chunks) => {
                const runs = [];
                for (let i = 0; i < chunks.length; ++i) {
                    const c = chunks[i].count;
                    if (runs.length === 0 || runs[runs.length - 1].spc !== c) {
                        runs.push({ firstChunk: i + 1, spc: c });
                    }
                }
                const b = new Uint8Array(4 + runs.length * 12);
                writeU32(b, 0, runs.length);
                for (let i = 0; i < runs.length; ++i) {
                    writeU32(b, 4 + i * 12, runs[i].firstChunk);
                    writeU32(b, 8 + i * 12, runs[i].spc);
                    writeU32(b, 12 + i * 12, 1); // sample_description_index
                }
                return fullBox("stsc", 0, 0, b);
            };

            const buildStsz = (samples) => {
                const b = new Uint8Array(8 + samples.length * 4);
                writeU32(b, 4, samples.length);
                for (let i = 0; i < samples.length; ++i) {
                    writeU32(b, 8 + i * 4, samples[i].data.byteLength);
                }
                return fullBox("stsz", 0, 0, b);
            };

            const buildChunkOffsetBox = (chunks, use64) => {
                if (use64) {
                    const b = new Uint8Array(4 + chunks.length * 8);
                    writeU32(b, 0, chunks.length);
                    for (let i = 0; i < chunks.length; ++i) {
                        writeU64(b, 4 + i * 8, chunks[i].offset);
                    }
                    return fullBox("co64", 0, 0, b);
                }
                const b = new Uint8Array(4 + chunks.length * 4);
                writeU32(b, 0, chunks.length);
                for (let i = 0; i < chunks.length; ++i) {
                    writeU32(b, 4 + i * 4, chunks[i].offset);
                }
                return fullBox("stco", 0, 0, b);
            };

            const buildMoov = (use64Offsets) => {
                const videoStblChildren = [
                    buildAvc1Stsd(dims.width, dims.height),
                    buildStts(videoDurations),
                    buildStss(videoSamples),
                    buildStsc(videoChunks),
                    buildStsz(videoSamples),
                    buildChunkOffsetBox(videoChunks, use64Offsets)
                ];
                if (hasNonZeroCts) {
                    videoStblChildren.splice(2, 0, buildCtts(videoCts));
                }

                const videoTrak = box(
                    "trak",
                    buildTkhd(1, movieDuration, dims.width, dims.height, false),
                    box(
                        "mdia",
                        buildMdhd(MP4_TIMESCALE, videoTotalDur),
                        buildHdlr("vide", "VideoHandler"),
                        box(
                            "minf",
                            fullBox("vmhd", 0, 1, new Uint8Array(8)),
                            buildDinf(),
                            box("stbl", ...videoStblChildren)
                        )
                    )
                );

                const moovChildren = [buildMvhd(movieDuration), videoTrak];

                if (hasAudio) {
                    const audioDurs = new Array(audioSamples.length).fill(1024);
                    const audioTrak = box(
                        "trak",
                        buildTkhd(2, movieDuration, 0, 0, true),
                        box(
                            "mdia",
                            buildMdhd(audioSampleRate, audioTotalDur),
                            buildHdlr("soun", "SoundHandler"),
                            box(
                                "minf",
                                fullBox("smhd", 0, 0, new Uint8Array(4)),
                                buildDinf(),
                                box(
                                    "stbl",
                                    buildMp4aStsd(),
                                    buildStts(audioDurs),
                                    buildStsc(audioChunks),
                                    buildStsz(audioSamples),
                                    buildChunkOffsetBox(audioChunks, use64Offsets)
                                )
                            )
                        )
                    );
                    moovChildren.push(audioTrak);
                }

                return box("moov", ...moovChildren);
            };

            const ftyp = buildFtyp();
            // Measure moov size first with 32-bit offsets, upgrade to 64-bit if file > 4GB
            let probeMoov = buildMoov(false);
            let firstChunkOffset = ftyp.byteLength + probeMoov.byteLength + mdatHeaderSize;
            let use64Offsets = (firstChunkOffset + totalMdatPayload) > 0xffffffff;
            if (use64Offsets) {
                probeMoov = buildMoov(true);
                firstChunkOffset = ftyp.byteLength + probeMoov.byteLength + mdatHeaderSize;
            }

            // Assign exact chunk byte offsets (interleaved: video chunks then audio chunks, or interleaved 1:1)
            const mdatParts = [];
            let cursor = firstChunkOffset;
            let vi = 0;
            let ai = 0;
            while (vi < videoChunks.length || ai < audioChunks.length) {
                if (vi < videoChunks.length) {
                    const vc = videoChunks[vi++];
                    vc.offset = cursor;
                    cursor += vc.bytes;
                    for (let k = 0; k < vc.slices.length; ++k) {
                        mdatParts.push(vc.slices[k]);
                    }
                }
                if (ai < audioChunks.length) {
                    const ac = audioChunks[ai++];
                    ac.offset = cursor;
                    cursor += ac.bytes;
                    for (let k = 0; k < ac.slices.length; ++k) {
                        mdatParts.push(ac.slices[k]);
                    }
                }
            }

            const finalMoov = buildMoov(use64Offsets);
            let mdatHeader;
            if (use64BitMdat) {
                mdatHeader = new Uint8Array(16);
                writeU32(mdatHeader, 0, 1);
                mdatHeader.set(strBytes("mdat"), 4);
                writeU64(mdatHeader, 8, totalMdatPayload + 16);
            } else {
                mdatHeader = new Uint8Array(8);
                writeU32(mdatHeader, 0, totalMdatPayload + 8);
                mdatHeader.set(strBytes("mdat"), 4);
            }

            return [ftyp, finalMoov, mdatHeader, ...mdatParts];
        };

        return { feed, finish };
    }

    function remuxSegments(segmentBuffers) {
        const parser = createParser();
        for (let i = 0; i < segmentBuffers.length; ++i) {
            if (segmentBuffers[i] && segmentBuffers[i].byteLength > 0) {
                parser.feed(segmentBuffers[i]);
            }
        }
        return parser.finish();
    }

    const exportsObj = {
        createParser,
        remuxSegments
    };

    if (typeof globalThis !== "undefined") {
        globalThis.VDH_TS2MP4 = exportsObj;
    }
    if (typeof module !== "undefined" && typeof module.exports !== "undefined") {
        module.exports = exportsObj;
    }
})();

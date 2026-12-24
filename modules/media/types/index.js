"use strict";
// ── 미디어 기록 모듈 공통 타입 (백엔드·화면이 함께 씀) ─────────────────
//
// 날짜는 'YYYY-MM-DD' 글자, null 이면 "미상". 화수·수량도 null = 미상.
Object.defineProperty(exports, "__esModule", { value: true });
exports.LINK_TYPES = exports.OWNED_TYPES = exports.RUN_STATUSES = exports.WATCH_STATUSES = exports.ENTRY_TYPES = exports.WORK_KINDS = void 0;
exports.WORK_KINDS = ['series', 'movie'];
/** 항목 종류: 시즌(n기)·파트(쿨)·OVA·OAD·극장판/영화·스페셜·기타 */
exports.ENTRY_TYPES = ['season', 'part', 'ova', 'oad', 'movie', 'special', 'other'];
/** 항목의 시청 상태: 예정·시청 중·완료·보류·후속작 대기 */
exports.WATCH_STATUSES = ['planned', 'watching', 'completed', 'on_hold', 'waiting_sequel'];
/** 시청 회차의 상태 (재시청마다 회차 하나) */
exports.RUN_STATUSES = ['watching', 'completed', 'on_hold', 'stopped'];
exports.OWNED_TYPES = ['episodes', 'paper_book', 'ebook', 'goods', 'disc', 'other'];
exports.LINK_TYPES = ['ott', 'original', 'wiki', 'official', 'other'];

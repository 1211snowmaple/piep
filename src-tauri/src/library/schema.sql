-- スキーマ 34 の基準定義。移行 1〜34 の履歴は Git に残す。

CREATE TABLE library_meta (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    library_id BLOB NOT NULL CHECK(length(library_id) = 16),
    storage_version INTEGER NOT NULL DEFAULT 1 CHECK(storage_version>0),
    min_reader_version INTEGER NOT NULL DEFAULT 1 CHECK(min_reader_version>0),
    min_writer_version INTEGER NOT NULL DEFAULT 1 CHECK(min_writer_version>0),
    generation INTEGER NOT NULL DEFAULT 0 CHECK(generation >= 0)
, watch_generation INTEGER NOT NULL DEFAULT 0 CHECK(watch_generation>=0)) STRICT;

CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY,
    checksum BLOB NOT NULL CHECK(length(checksum) = 32),
    applied_at INTEGER NOT NULL
) STRICT;

CREATE TABLE entities (
    id BLOB PRIMARY KEY CHECK(length(id) = 16),
    kind TEXT NOT NULL CHECK(kind IN ('work','person','series','collection')),
    created_at INTEGER NOT NULL,
    deleted_at INTEGER,
    UNIQUE(id,kind)
) STRICT;

CREATE TABLE external_identities (
    provider TEXT NOT NULL,
    kind TEXT NOT NULL,
    external_key TEXT NOT NULL CHECK(length(external_key) > 0),
    entity_id BLOB NOT NULL,
    PRIMARY KEY(provider,kind,external_key),
    FOREIGN KEY(entity_id,kind) REFERENCES entities(id,kind)
) STRICT;

CREATE TABLE works (
    id BLOB PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'work' CHECK(kind = 'work'),
    content_type TEXT NOT NULL,
    FOREIGN KEY(id,kind) REFERENCES entities(id,kind)
) STRICT;

CREATE TABLE people (
    id BLOB PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'person' CHECK(kind = 'person'),
    FOREIGN KEY(id,kind) REFERENCES entities(id,kind)
) STRICT;

CREATE TABLE series (
    id BLOB PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'series' CHECK(kind = 'series'),
    FOREIGN KEY(id,kind) REFERENCES entities(id,kind)
) STRICT;

CREATE TABLE collections (
    id BLOB PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'collection' CHECK(kind = 'collection'),
    title TEXT NOT NULL,
    description TEXT,
    appearance_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(appearance_json)),
    cover_work_id BLOB REFERENCES works(id),
    cover_file_id BLOB REFERENCES content_files(id),
    ordered INTEGER NOT NULL DEFAULT 1 CHECK(ordered IN (0,1)),
    generation INTEGER NOT NULL DEFAULT 0 CHECK(generation >= 0), updated_at INTEGER,
    FOREIGN KEY(id,kind) REFERENCES entities(id,kind)
) STRICT;

CREATE TABLE collection_members (
    collection_id BLOB NOT NULL REFERENCES collections(id),
    work_id BLOB NOT NULL REFERENCES works(id),
    position INTEGER NOT NULL CHECK(position >= 0),
    title_at_add TEXT NOT NULL DEFAULT '',
    author_at_add TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'main',
    added_by TEXT NOT NULL DEFAULT 'manual',
    pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
    note TEXT,
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(collection_id,work_id)
) STRICT;

CREATE TABLE chunks (
    id BLOB PRIMARY KEY CHECK(length(id) = 32),
    original_size INTEGER NOT NULL CHECK(original_size BETWEEN 0 AND 8388608)
) STRICT;

CREATE TABLE chunk_storage (
    chunk_id BLOB NOT NULL REFERENCES chunks(id),
    codec TEXT NOT NULL CHECK(codec IN ('raw','zstd')),
    stored_size INTEGER NOT NULL CHECK(stored_size >= 57),
    verified_at INTEGER NOT NULL,
    PRIMARY KEY(chunk_id,codec)
) STRICT;

CREATE TABLE content_files (
    id BLOB PRIMARY KEY CHECK(length(id) = 32),
    original_size INTEGER NOT NULL CHECK(original_size >= 0),
    sealed INTEGER NOT NULL DEFAULT 0 CHECK(sealed IN (0,1))
) STRICT;

CREATE TABLE file_chunks (
    file_id BLOB NOT NULL REFERENCES content_files(id),
    ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
    offset INTEGER NOT NULL CHECK(offset >= 0),
    chunk_id BLOB NOT NULL REFERENCES chunks(id),
    PRIMARY KEY(file_id,ordinal),
    UNIQUE(file_id,offset)
) STRICT;

CREATE TABLE source_revisions (
    id BLOB PRIMARY KEY CHECK(length(id) = 16),
    entity_id BLOB NOT NULL REFERENCES entities(id),
    ordinal INTEGER NOT NULL CHECK(ordinal > 0),
    discovered_at INTEGER NOT NULL, repair INTEGER NOT NULL DEFAULT 0 CHECK(repair IN (0,1)),
    UNIQUE(entity_id,ordinal),
    UNIQUE(entity_id,id)
) STRICT;

CREATE TABLE acquisition_observations (
    id BLOB PRIMARY KEY CHECK(length(id) = 16),
    entity_id BLOB NOT NULL REFERENCES entities(id),
    request_id BLOB NOT NULL UNIQUE CHECK(length(request_id) = 16),
    request_hash BLOB NOT NULL REFERENCES content_files(id) CHECK(length(request_hash) = 32),
    acquired_at INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL,
    route TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('available','restricted','missing','error','imported')),
    raw_file_id BLOB REFERENCES content_files(id),
    body_file_id BLOB REFERENCES content_files(id),
    body_format TEXT CHECK(body_format IN ('plain_text_v1','pixiv_text_v1','fanbox_body_v1')),
    result_snapshot_id BLOB,
    created_revision INTEGER NOT NULL DEFAULT 0 CHECK(created_revision IN (0,1)),
    CHECK((body_file_id IS NULL)=(body_format IS NULL)),
    UNIQUE(entity_id,id),
    FOREIGN KEY(entity_id,result_snapshot_id) REFERENCES revision_snapshots(entity_id,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TABLE revision_snapshots (
    id BLOB PRIMARY KEY CHECK(length(id) = 16),
    entity_id BLOB NOT NULL,
    revision_id BLOB NOT NULL,
    sequence INTEGER NOT NULL CHECK(sequence>0),
    metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
    field_states_json TEXT NOT NULL CHECK(json_valid(field_states_json)),
    body_file_id BLOB REFERENCES content_files(id),
    body_format TEXT CHECK(body_format IN ('plain_text_v1','pixiv_text_v1','fanbox_body_v1')),
    body_semantic_hash BLOB CHECK(body_semantic_hash IS NULL OR length(body_semantic_hash)=32),
    body_semantic_rule INTEGER NOT NULL DEFAULT 1 CHECK(body_semantic_rule>0),
    interpretation_version INTEGER NOT NULL CHECK(interpretation_version > 0),
    semantic_rule INTEGER NOT NULL CHECK(semantic_rule > 0),
    manifest_rule INTEGER NOT NULL DEFAULT 1 CHECK(manifest_rule > 0),
    semantic_hash BLOB NOT NULL CHECK(length(semantic_hash) = 32),
    manifest_hash BLOB NOT NULL CHECK(length(manifest_hash) = 32),
    created_at INTEGER NOT NULL,
    published INTEGER NOT NULL DEFAULT 0 CHECK(published IN (0,1)),
    CHECK((body_file_id IS NULL)=(body_format IS NULL) AND (body_file_id IS NULL)=(body_semantic_hash IS NULL)),
    UNIQUE(entity_id,id),
    UNIQUE(entity_id,id,published),
    UNIQUE(entity_id,sequence),
    FOREIGN KEY(entity_id,revision_id) REFERENCES source_revisions(entity_id,id)
) STRICT;

CREATE TABLE snapshot_observations (
    entity_id BLOB NOT NULL,
    snapshot_id BLOB NOT NULL,
    observation_id BLOB NOT NULL,
    PRIMARY KEY(snapshot_id,observation_id),
    FOREIGN KEY(entity_id,snapshot_id) REFERENCES revision_snapshots(entity_id,id),
    FOREIGN KEY(entity_id,observation_id) REFERENCES acquisition_observations(entity_id,id)
) STRICT;

CREATE TABLE snapshot_files (
    id BLOB PRIMARY KEY CHECK(length(id) = 16),
    snapshot_id BLOB NOT NULL REFERENCES revision_snapshots(id),
    slot TEXT NOT NULL,
    file_id BLOB NOT NULL REFERENCES content_files(id),
    original_name TEXT NOT NULL,
    mime_type TEXT,
    role TEXT NOT NULL CHECK(role IN ('raw','attachment','document','other')),
    UNIQUE(snapshot_id,slot)
) STRICT;

CREATE TABLE source_media (
    id BLOB PRIMARY KEY CHECK(length(id) = 16),
    provider TEXT NOT NULL,
    kind TEXT NOT NULL,
    source_key TEXT,
    identity_rule INTEGER NOT NULL CHECK(identity_rule > 0),
    UNIQUE(provider,kind,identity_rule,source_key)
) STRICT;

CREATE TABLE media_renditions (
    id BLOB PRIMARY KEY CHECK(length(id) = 16),
    media_id BLOB NOT NULL REFERENCES source_media(id),
    file_id BLOB NOT NULL REFERENCES content_files(id),
    width INTEGER CHECK(width > 0),
    height INTEGER CHECK(height > 0),
    mime_type TEXT NOT NULL,
    quality TEXT NOT NULL CHECK(quality IN ('original','master','thumbnail','unknown')),
    UNIQUE(media_id,id)
) STRICT;

CREATE TABLE media_observations (
    id BLOB PRIMARY KEY CHECK(length(id) = 16),
    rendition_id BLOB NOT NULL REFERENCES media_renditions(id),
    url TEXT,
    acquired_at INTEGER NOT NULL,
    route TEXT NOT NULL
) STRICT;

CREATE TABLE snapshot_media (
    snapshot_id BLOB NOT NULL REFERENCES revision_snapshots(id),
    slot TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('cover','inline','illustration','icon','banner')),
    media_id BLOB NOT NULL REFERENCES source_media(id),
    rendition_id BLOB,
    original_name TEXT NOT NULL,
    PRIMARY KEY(snapshot_id,slot),
    FOREIGN KEY(media_id,rendition_id) REFERENCES media_renditions(media_id,id)
) STRICT;

CREATE TABLE snapshot_people (
    snapshot_id BLOB NOT NULL REFERENCES revision_snapshots(id),
    person_id BLOB NOT NULL REFERENCES people(id),
    role TEXT NOT NULL,
    display_name TEXT NOT NULL,
    PRIMARY KEY(snapshot_id,person_id,role)
) STRICT;

CREATE TABLE snapshot_series (
    snapshot_id BLOB NOT NULL REFERENCES revision_snapshots(id),
    series_id BLOB NOT NULL REFERENCES series(id),
    title TEXT NOT NULL,
    position INTEGER,
    PRIMARY KEY(snapshot_id,series_id)
) STRICT;

CREATE TABLE tags (
    id BLOB PRIMARY KEY CHECK(length(id) = 16),
    provider TEXT NOT NULL,
    name TEXT NOT NULL,
    UNIQUE(provider,name)
) STRICT;

CREATE TABLE snapshot_tags (
    snapshot_id BLOB NOT NULL REFERENCES revision_snapshots(id),
    tag_id BLOB NOT NULL REFERENCES tags(id),
    PRIMARY KEY(snapshot_id,tag_id)
) STRICT;

CREATE TABLE entity_current (
    entity_id BLOB PRIMARY KEY REFERENCES entities(id),
    snapshot_id BLOB NOT NULL,
    published INTEGER NOT NULL DEFAULT 1 CHECK(published = 1),
    generation INTEGER NOT NULL CHECK(generation > 0),
    UNIQUE(entity_id,snapshot_id),
    FOREIGN KEY(entity_id,snapshot_id,published) REFERENCES revision_snapshots(entity_id,id,published)
) STRICT;

CREATE TABLE library_items (
    work_id BLOB PRIMARY KEY REFERENCES works(id),
    added_at INTEGER NOT NULL,
    generation INTEGER NOT NULL CHECK(generation > 0)
) STRICT;

CREATE TABLE source_entity_state (
    entity_id BLOB PRIMARY KEY REFERENCES entities(id),
    last_checked_at INTEGER,
    last_fetched_at INTEGER
, last_deep_checked_at INTEGER, source_updated_at INTEGER) STRICT;

CREATE TABLE edit_revisions (
    id BLOB PRIMARY KEY CHECK(length(id) = 16),
    work_id BLOB NOT NULL REFERENCES works(id),
    base_snapshot_id BLOB NOT NULL,
    parent_id BLOB,
    content_file_id BLOB NOT NULL REFERENCES content_files(id),
    created_at INTEGER NOT NULL,
    sealed INTEGER NOT NULL DEFAULT 0 CHECK(sealed IN (0,1)),
    base_published INTEGER NOT NULL DEFAULT 1 CHECK(base_published=1),
    UNIQUE(work_id,id),
    UNIQUE(work_id,id,sealed),
    FOREIGN KEY(work_id,base_snapshot_id,base_published) REFERENCES revision_snapshots(entity_id,id,published),
    FOREIGN KEY(work_id,parent_id,base_published) REFERENCES edit_revisions(work_id,id,sealed)
) STRICT;

CREATE TABLE edit_documents (
    work_id BLOB NOT NULL REFERENCES works(id),
    user_id BLOB NOT NULL CHECK(length(user_id) = 16),
    active_id BLOB,
    draft_id BLOB,
    generation INTEGER NOT NULL CHECK(generation >= 0),
    sealed INTEGER NOT NULL DEFAULT 1 CHECK(sealed=1),
    PRIMARY KEY(work_id,user_id),
    FOREIGN KEY(work_id,active_id,sealed) REFERENCES edit_revisions(work_id,id,sealed),
    FOREIGN KEY(work_id,draft_id,sealed) REFERENCES edit_revisions(work_id,id,sealed)
) STRICT;

CREATE TABLE edit_media (
    edit_id BLOB NOT NULL REFERENCES edit_revisions(id),
    slot TEXT NOT NULL,
    file_id BLOB NOT NULL REFERENCES content_files(id),
    original_name TEXT NOT NULL,
    mime_type TEXT,
    PRIMARY KEY(edit_id,slot)
) STRICT;

CREATE TABLE edit_blocks (
    edit_id BLOB NOT NULL REFERENCES edit_revisions(id),
    block_id BLOB NOT NULL CHECK(length(block_id)=16),
    ordinal INTEGER NOT NULL CHECK(ordinal>=0),
    kind TEXT NOT NULL,
    text TEXT,
    attrs_json TEXT NOT NULL CHECK(json_valid(attrs_json)),
    media_slot TEXT,
    PRIMARY KEY(edit_id,block_id),
    UNIQUE(edit_id,ordinal),
    FOREIGN KEY(edit_id,media_slot) REFERENCES edit_media(edit_id,slot)
) STRICT;

CREATE TABLE work_user_state (
    work_id BLOB NOT NULL REFERENCES works(id),
    user_id BLOB NOT NULL CHECK(length(user_id) = 16),
    favorite INTEGER NOT NULL CHECK(favorite IN (0,1)),
    generation INTEGER NOT NULL CHECK(generation > 0), watching INTEGER NOT NULL DEFAULT 0 CHECK(watching IN (0,1)),
    PRIMARY KEY(work_id,user_id)
) STRICT;

CREATE TABLE reading_positions (
    work_id BLOB NOT NULL REFERENCES works(id),
    user_id BLOB NOT NULL CHECK(length(user_id) = 16),
    snapshot_id BLOB,
    edit_id BLOB,
    anchor_json TEXT CHECK(anchor_json IS NULL OR json_valid(anchor_json)),
    cleared INTEGER NOT NULL CHECK(cleared IN (0,1)),
    finished INTEGER NOT NULL CHECK(finished IN (0,1)),
    device_id BLOB NOT NULL CHECK(length(device_id)=16),
    updated_at INTEGER NOT NULL,
    published INTEGER NOT NULL DEFAULT 1 CHECK(published=1),
    generation INTEGER NOT NULL CHECK(generation > 0),
    PRIMARY KEY(work_id,user_id),
    CHECK((cleared=1 AND snapshot_id IS NULL AND edit_id IS NULL AND anchor_json IS NULL AND finished=0)
       OR (cleared=0 AND ((snapshot_id IS NULL) <> (edit_id IS NULL)) AND anchor_json IS NOT NULL)),
    FOREIGN KEY(work_id,snapshot_id,published) REFERENCES revision_snapshots(entity_id,id,published),
    FOREIGN KEY(work_id,edit_id,published) REFERENCES edit_revisions(work_id,id,sealed)
) STRICT;

CREATE TABLE storage_operations (
    id BLOB PRIMARY KEY CHECK(length(id) = 16),
    kind TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('prepared','committed','complete','failed')),
    payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
    created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE watch_targets (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    entity_id BLOB NOT NULL UNIQUE REFERENCES entities(id),
    display_name TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    last_checked_at INTEGER,
    last_seen_external_key TEXT,
    last_seen_source_updated_at INTEGER,
    last_hit_at INTEGER,
    consecutive_errors INTEGER NOT NULL DEFAULT 0 CHECK(consecutive_errors>=0),
    options_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(options_json)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE watch_groups (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    name TEXT NOT NULL UNIQUE,
    sort_order INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE watch_group_members (
    group_id BLOB NOT NULL REFERENCES watch_groups(id),
    target_id BLOB NOT NULL REFERENCES watch_targets(id),
    PRIMARY KEY(group_id,target_id)
) STRICT;

CREATE TABLE user_tags (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    user_id BLOB NOT NULL CHECK(length(user_id)=16),
    name TEXT NOT NULL,
    UNIQUE(user_id,name),
    UNIQUE(user_id,id)
) STRICT;

CREATE TABLE work_user_tag_state (
    work_id BLOB NOT NULL REFERENCES works(id),
    user_id BLOB NOT NULL CHECK(length(user_id)=16),
    generation INTEGER NOT NULL CHECK(generation>0),
    PRIMARY KEY(work_id,user_id)
) STRICT;

CREATE TABLE work_user_tags (
    work_id BLOB NOT NULL REFERENCES works(id),
    user_id BLOB NOT NULL CHECK(length(user_id)=16),
    tag_id BLOB NOT NULL,
    provenance TEXT NOT NULL CHECK(provenance IN ('manual','accepted_model')),
    PRIMARY KEY(work_id,user_id,tag_id),
    FOREIGN KEY(user_id,tag_id) REFERENCES user_tags(user_id,id),
    FOREIGN KEY(work_id,user_id) REFERENCES work_user_tag_state(work_id,user_id)
) STRICT;

CREATE TABLE work_links (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    from_work_id BLOB NOT NULL REFERENCES works(id),
    to_work_id BLOB NOT NULL REFERENCES works(id),
    relation TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('observed','accepted','rejected')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(from_work_id,to_work_id,relation)
) STRICT;

CREATE TABLE link_evidence (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    link_id BLOB NOT NULL REFERENCES work_links(id),
    kind TEXT NOT NULL,
    decision TEXT NOT NULL CHECK(decision IN ('observed','accepted','rejected')),
    anchor_text TEXT,
    context_text TEXT,
    confidence REAL NOT NULL CHECK(confidence>=0 AND confidence<=1),
    observed_at INTEGER NOT NULL
) STRICT;

CREATE TABLE collection_pair_feedback (
    left_work_id BLOB NOT NULL REFERENCES works(id),
    right_work_id BLOB NOT NULL REFERENCES works(id),
    decision TEXT NOT NULL CHECK(decision IN ('accept','reject')),
    rule_version TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(left_work_id,right_work_id),
    CHECK(left_work_id<right_work_id)
) STRICT;

CREATE TABLE collection_suggestions (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    title TEXT NOT NULL,
    ordered INTEGER NOT NULL CHECK(ordered IN (0,1)),
    track TEXT NOT NULL CHECK(track IN ('sequence','theme')),
    origin TEXT NOT NULL CHECK(origin IN ('seed','sweep')),
    decision TEXT NOT NULL CHECK(decision IN ('pending','accepted','rejected')),
    score REAL NOT NULL CHECK(score>=0 AND score<=1),
    rule_version TEXT NOT NULL,
    explanation TEXT,
    name_options_json TEXT NOT NULL CHECK(json_valid(name_options_json) AND json_type(name_options_json)='array'),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    generation INTEGER NOT NULL CHECK(generation>0)
) STRICT;

CREATE TABLE collection_suggestion_seeds (
    suggestion_id BLOB NOT NULL REFERENCES collection_suggestions(id),
    work_id BLOB NOT NULL REFERENCES works(id),
    position INTEGER NOT NULL CHECK(position>=0),
    PRIMARY KEY(suggestion_id,work_id),
    UNIQUE(suggestion_id,position)
) STRICT;

CREATE TABLE collection_suggestion_members (
    suggestion_id BLOB NOT NULL REFERENCES collection_suggestions(id),
    work_id BLOB NOT NULL REFERENCES works(id),
    title_at_proposal TEXT NOT NULL,
    author_at_proposal TEXT NOT NULL,
    preview_file_id BLOB REFERENCES content_files(id),
    preview_name TEXT,
    text_length INTEGER NOT NULL CHECK(text_length>=0),
    position INTEGER NOT NULL CHECK(position>=0),
    score REAL NOT NULL CHECK(score>=0 AND score<=1),
    selected INTEGER NOT NULL CHECK(selected IN (0,1)),
    evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json) AND json_type(evidence_json)='array'),
    PRIMARY KEY(suggestion_id,work_id),
    UNIQUE(suggestion_id,position),
    CHECK((preview_file_id IS NULL)=(preview_name IS NULL))
) STRICT;

CREATE TABLE acquisition_heads (
    entity_id BLOB PRIMARY KEY REFERENCES entities(id),
    epoch INTEGER NOT NULL CHECK(epoch>0)
) STRICT;

CREATE TABLE acquisition_attempts (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    entity_id BLOB NOT NULL REFERENCES entities(id),
    provider TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('work','person','series')),
    external_key TEXT NOT NULL,
    route TEXT NOT NULL,
    epoch INTEGER NOT NULL CHECK(epoch>0),
    base_snapshot_id BLOB,
    base_generation INTEGER NOT NULL CHECK(base_generation>=0),
    started_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','complete','superseded','cancelled')),
    input_manifest_file_id BLOB REFERENCES content_files(id),
    observation_id BLOB,
    result_snapshot_id BLOB,
    finished_at INTEGER,
    published INTEGER NOT NULL DEFAULT 1 CHECK(published=1),
    UNIQUE(entity_id,epoch),
    FOREIGN KEY(entity_id,base_snapshot_id,published) REFERENCES revision_snapshots(entity_id,id,published),
    FOREIGN KEY(entity_id,result_snapshot_id,published) REFERENCES revision_snapshots(entity_id,id,published) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(entity_id,observation_id) REFERENCES acquisition_observations(entity_id,id) DEFERRABLE INITIALLY DEFERRED,
    CHECK((base_snapshot_id IS NULL AND base_generation=0) OR (base_snapshot_id IS NOT NULL AND base_generation>0)),
    CHECK((state='pending' AND input_manifest_file_id IS NULL AND observation_id IS NULL AND result_snapshot_id IS NULL AND finished_at IS NULL)
       OR (state='complete' AND input_manifest_file_id IS NOT NULL AND observation_id IS NOT NULL AND result_snapshot_id IS NOT NULL AND finished_at IS NOT NULL)
       OR (state='superseded' AND input_manifest_file_id IS NOT NULL AND observation_id IS NULL AND result_snapshot_id IS NULL AND finished_at IS NOT NULL)
       OR (state='cancelled' AND input_manifest_file_id IS NULL AND observation_id IS NULL AND result_snapshot_id IS NULL AND finished_at IS NOT NULL))
) STRICT;

CREATE TABLE acquisition_inputs (
    attempt_id BLOB NOT NULL REFERENCES acquisition_attempts(id),
    role TEXT NOT NULL CHECK(role IN ('raw_part','raw','body','media','attachment','request')),
    slot TEXT NOT NULL,
    file_id BLOB NOT NULL REFERENCES content_files(id),
    PRIMARY KEY(attempt_id,role,slot)
) STRICT;

CREATE TABLE saved_searches (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    user_id BLOB NOT NULL CHECK(length(user_id)=16),
    name TEXT NOT NULL CHECK(length(name)>0),
    query TEXT,
    params_json TEXT NOT NULL CHECK(json_valid(params_json) AND json_type(params_json)='object'),
    definition_version INTEGER NOT NULL CHECK(definition_version=1),
    position INTEGER NOT NULL CHECK(position>=0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    generation INTEGER NOT NULL CHECK(generation>0),
    deleted_at INTEGER,
    UNIQUE(id,user_id),
    UNIQUE(user_id,position)
) STRICT;

CREATE TABLE reader_binding_sets (
    entity_id BLOB NOT NULL,
    snapshot_id BLOB NOT NULL,
    recipe INTEGER NOT NULL CHECK(recipe=1),
    source_manifest BLOB NOT NULL CHECK(length(source_manifest)=32),
    body_file_id BLOB NOT NULL REFERENCES content_files(id),
    bindings_hash BLOB NOT NULL CHECK(length(bindings_hash)=32),
    sealed INTEGER NOT NULL DEFAULT 0 CHECK(sealed IN (0,1)),
    PRIMARY KEY(snapshot_id,recipe),
    FOREIGN KEY(entity_id,snapshot_id) REFERENCES revision_snapshots(entity_id,id)
) STRICT;

CREATE TABLE reader_bindings (
    snapshot_id BLOB NOT NULL,
    recipe INTEGER NOT NULL,
    reference_json TEXT NOT NULL CHECK(json_valid(reference_json) AND json_type(reference_json)='object'),
    media_slot TEXT,
    file_slot TEXT,
    unavailable INTEGER NOT NULL CHECK(unavailable IN (0,1)),
    PRIMARY KEY(snapshot_id,recipe,reference_json),
    FOREIGN KEY(snapshot_id,recipe) REFERENCES reader_binding_sets(snapshot_id,recipe),
    FOREIGN KEY(snapshot_id,media_slot) REFERENCES snapshot_media(snapshot_id,slot),
    FOREIGN KEY(snapshot_id,file_slot) REFERENCES snapshot_files(snapshot_id,slot),
    CHECK((unavailable=1 AND media_slot IS NULL AND file_slot IS NULL)
       OR (unavailable=0 AND ((media_slot IS NOT NULL AND file_slot IS NULL) OR (media_slot IS NULL AND file_slot IS NOT NULL))))
) STRICT;

CREATE TABLE acquisition_reader_outputs (
    attempt_id BLOB PRIMARY KEY REFERENCES acquisition_attempts(id),
    entity_id BLOB NOT NULL,
    snapshot_id BLOB NOT NULL,
    recipe INTEGER NOT NULL CHECK(recipe=1),
    bindings_hash BLOB NOT NULL CHECK(length(bindings_hash)=32),
    FOREIGN KEY(entity_id,snapshot_id) REFERENCES revision_snapshots(entity_id,id),
    FOREIGN KEY(snapshot_id,recipe) REFERENCES reader_binding_sets(snapshot_id,recipe)
) STRICT;

CREATE TABLE job_history (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    origin TEXT NOT NULL CHECK(origin='legacy-update-v1'),
    scope TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status='completed'),
    watch_saved INTEGER NOT NULL CHECK(watch_saved IN (0,1)),
    new_works_only INTEGER NOT NULL CHECK(new_works_only IN (0,1)),
    totals INTEGER NOT NULL CHECK(totals>=0),
    processed INTEGER NOT NULL CHECK(processed>=0),
    candidate_count INTEGER NOT NULL CHECK(candidate_count>=0),
    saved_count INTEGER NOT NULL CHECK(saved_count>=0),
    error_count INTEGER NOT NULL CHECK(error_count>=0),
    active_label TEXT,
    started_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER,
    sealed INTEGER NOT NULL DEFAULT 0 CHECK(sealed IN (0,1))
) STRICT;

CREATE TABLE job_history_items (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    job_id BLOB NOT NULL REFERENCES job_history(id),
    sequence INTEGER NOT NULL,
    item_type TEXT NOT NULL CHECK(item_type IN ('work','target','candidate')),
    entity_id BLOB REFERENCES entities(id),
    target_type TEXT,
    title TEXT NOT NULL,
    payload_file_id BLOB NOT NULL REFERENCES content_files(id),
    status TEXT NOT NULL CHECK(status IN ('done','saved','skipped','held','failed')),
    error TEXT,
    result_work_id BLOB REFERENCES works(id),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(job_id,sequence),
    CHECK(item_type<>'target' OR (target_type IS NOT NULL AND target_type IN ('author','creator','series','work')))
) STRICT;

CREATE TABLE job_history_logs (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    job_id BLOB NOT NULL REFERENCES job_history(id),
    sequence INTEGER NOT NULL,
    log_type TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(job_id,sequence)
) STRICT;

CREATE TABLE body_text_stats (
    file_id BLOB PRIMARY KEY REFERENCES content_files(id),
    text_length INTEGER NOT NULL CHECK(text_length >= 0)
) STRICT, WITHOUT ROWID;

CREATE TABLE work_current_projection (
    work_id BLOB PRIMARY KEY REFERENCES library_items(work_id),
    snapshot_id BLOB NOT NULL,
    edit_id BLOB,
    provider TEXT NOT NULL,
    external_key TEXT NOT NULL,
    content_type TEXT NOT NULL,
    title TEXT NOT NULL,
    author_name TEXT NOT NULL,
    saved_at INTEGER NOT NULL,
    published_at INTEGER,
    updated_at INTEGER,
    text_length INTEGER NOT NULL CHECK(text_length >= 0),
    logical_size INTEGER NOT NULL CHECK(logical_size >= 0),
    media_count INTEGER NOT NULL CHECK(media_count >= 0),
    version_number INTEGER NOT NULL CHECK(version_number > 0),
    favorite INTEGER NOT NULL CHECK(favorite IN (0,1)),
    recipe INTEGER NOT NULL CHECK(recipe > 0), watching INTEGER NOT NULL DEFAULT 0 CHECK(watching IN (0,1)), has_cover INTEGER NOT NULL DEFAULT 0 CHECK(has_cover IN (0,1)), in_series INTEGER NOT NULL DEFAULT 0 CHECK(in_series IN (0,1)), revised INTEGER NOT NULL DEFAULT 0 CHECK(revised IN (0,1)), image_count INTEGER NOT NULL DEFAULT 0 CHECK(image_count >= 0), file_count INTEGER NOT NULL DEFAULT 0 CHECK(file_count >= 0),
    FOREIGN KEY(work_id,snapshot_id) REFERENCES entity_current(entity_id,snapshot_id) DEFERRABLE INITIALLY DEFERRED
) STRICT, WITHOUT ROWID;

CREATE TABLE "discovery_candidates" (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    work_id BLOB NOT NULL REFERENCES works(id),
    kind TEXT NOT NULL CHECK(kind IN ('new','revision')),
    title TEXT NOT NULL,
    decision TEXT NOT NULL CHECK(decision IN ('pending','held','dismissed')),
    hold_kind TEXT CHECK(hold_kind IS NULL OR (decision='held' AND hold_kind<>'')),
    payload_file_id BLOB NOT NULL REFERENCES content_files(id),
    target_type TEXT,
    first_seen_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(work_id,kind)
) STRICT;

CREATE TABLE search_documents(
    doc_key INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id BLOB NOT NULL UNIQUE,
    snapshot_id BLOB,
    edit_id BLOB,
    user_tags TEXT,
    recipe INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE search_index_state(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    format TEXT NOT NULL,
    generation BLOB NOT NULL
) STRICT;

CREATE TABLE search_history_documents(
    doc_key INTEGER PRIMARY KEY AUTOINCREMENT,
    revision_id BLOB NOT NULL UNIQUE,
    work_id BLOB NOT NULL,
    snapshot_id BLOB,
    user_tags TEXT,
    recipe INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE search_history_state(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    format TEXT NOT NULL,
    generation BLOB NOT NULL
) STRICT;

CREATE TABLE semantic_documents(
    doc_key INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id BLOB NOT NULL UNIQUE,
    snapshot_id BLOB,
    edit_id BLOB,
    user_tags TEXT,
    recipe INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE edit_archive (
    work_id BLOB NOT NULL REFERENCES works(id),
    user_id BLOB NOT NULL CHECK(length(user_id) = 16),
    edit_id BLOB NOT NULL,
    sealed INTEGER NOT NULL DEFAULT 1 CHECK(sealed=1),
    PRIMARY KEY(work_id,user_id,edit_id),
    FOREIGN KEY(work_id,edit_id,sealed) REFERENCES edit_revisions(work_id,id,sealed)
) STRICT;

CREATE TABLE discovery_state (
    work_id BLOB PRIMARY KEY REFERENCES works(id),
    generation INTEGER NOT NULL CHECK(generation>=0)
) STRICT;

CREATE TABLE discovery_summaries (
    candidate_id BLOB PRIMARY KEY REFERENCES discovery_candidates(id) ON DELETE CASCADE,
    payload_file_id BLOB NOT NULL REFERENCES content_files(id),
    summary_json TEXT NOT NULL CHECK(json_valid(summary_json))
) STRICT;

CREATE TABLE job_history_visibility (
    job_id BLOB PRIMARY KEY REFERENCES job_history(id),
    hidden INTEGER NOT NULL CHECK(hidden IN (0,1)),
    updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE "outbox" (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id BLOB NOT NULL UNIQUE CHECK(length(request_id)=16),
    entity_id BLOB REFERENCES entities(id),
    operation TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
    created_at INTEGER NOT NULL,
    saved_search_id BLOB,
    user_id BLOB,
    watch_catalog_id INTEGER REFERENCES library_meta(singleton),
    history_catalog_id INTEGER REFERENCES library_meta(singleton),
    FOREIGN KEY(saved_search_id,user_id) REFERENCES saved_searches(id,user_id),
    CHECK((entity_id IS NOT NULL AND saved_search_id IS NULL AND user_id IS NULL AND watch_catalog_id IS NULL AND history_catalog_id IS NULL AND operation NOT IN ('saved_search','watch','job_history_visibility'))
       OR (entity_id IS NULL AND saved_search_id IS NOT NULL AND user_id IS NOT NULL AND watch_catalog_id IS NULL AND history_catalog_id IS NULL AND operation='saved_search')
       OR (entity_id IS NULL AND saved_search_id IS NULL AND user_id IS NULL AND watch_catalog_id IS NOT NULL AND watch_catalog_id=1 AND history_catalog_id IS NULL AND operation='watch')
       OR (entity_id IS NULL AND saved_search_id IS NULL AND user_id IS NULL AND watch_catalog_id IS NULL AND history_catalog_id IS NOT NULL AND history_catalog_id=1 AND operation='job_history_visibility'))
) STRICT;

CREATE TABLE execution_jobs (
    id BLOB PRIMARY KEY CHECK(length(id)=16),
    scope TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','running','paused','canceling','canceled','auth_required','failed','completed')),
    watch_saved INTEGER NOT NULL CHECK(watch_saved IN (0,1)),
    new_works_only INTEGER NOT NULL CHECK(new_works_only IN (0,1)),
    totals INTEGER NOT NULL DEFAULT 0 CHECK(totals>=0),
    processed INTEGER NOT NULL DEFAULT 0 CHECK(processed>=0),
    candidate_count INTEGER NOT NULL DEFAULT 0 CHECK(candidate_count>=0),
    saved_count INTEGER NOT NULL DEFAULT 0 CHECK(saved_count>=0),
    error_count INTEGER NOT NULL DEFAULT 0 CHECK(error_count>=0),
    active_label TEXT,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT
) STRICT;

CREATE TABLE execution_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_sequence INTEGER,
    job_id BLOB NOT NULL REFERENCES execution_jobs(id) ON DELETE CASCADE,
    item_type TEXT NOT NULL CHECK(item_type IN ('work','target','candidate')),
    entity_id BLOB REFERENCES entities(id),
    source TEXT,
    source_id TEXT,
    target_type TEXT,
    title TEXT NOT NULL,
    payload_file_id BLOB NOT NULL REFERENCES content_files(id),
    display_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(display_json)),
    known_hold INTEGER NOT NULL DEFAULT 0 CHECK(known_hold IN (0,1)),
    status TEXT NOT NULL CHECK(status IN ('queued','running','candidate','done','saved','skipped','held','failed')),
    error TEXT,
    result_work_id BLOB REFERENCES works(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, resume_generation INTEGER CHECK(resume_generation>=0),
    CHECK(result_work_id IS NULL OR result_work_id IS entity_id),
    CHECK((source IS NULL AND source_id IS NULL AND entity_id IS NULL)
       OR (source IS NOT NULL AND length(source)>0 AND source_id IS NOT NULL AND length(source_id)>0 AND entity_id IS NOT NULL))
) STRICT;

CREATE TABLE execution_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_sequence INTEGER,
    job_id BLOB NOT NULL REFERENCES execution_jobs(id) ON DELETE CASCADE,
    log_type TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE job_import_evidence (
    source_table TEXT NOT NULL CHECK(source_table IN ('update_jobs','update_job_items','update_job_logs')),
    file_id BLOB NOT NULL REFERENCES content_files(id),
    PRIMARY KEY(source_table,file_id)
) STRICT;

CREATE TABLE ai_notes (
    subject_type TEXT NOT NULL,
    subject_key TEXT NOT NULL,
    note_kind TEXT NOT NULL,
    text TEXT NOT NULL,
    source_tail TEXT,
    claims_json TEXT,
    model_id TEXT NOT NULL,
    feature_id TEXT NOT NULL,
    prompt_version TEXT NOT NULL,
    input_fingerprint TEXT NOT NULL,
    config_fingerprint TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(subject_type,subject_key,note_kind)
) STRICT;

CREATE TABLE library_tasks (
    name TEXT PRIMARY KEY CHECK(name IN ('fold_volatile_revisions')),
    created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE pending_edit_images (
    id BLOB PRIMARY KEY NOT NULL CHECK(length(id)=16),
    file_id BLOB NOT NULL REFERENCES content_files(id),
    expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE repair_attempts (
    work_id BLOB PRIMARY KEY REFERENCES works(id),
    snapshot_id BLOB NOT NULL,
    gap_fingerprint BLOB NOT NULL CHECK(length(gap_fingerprint)=32),
    attempts INTEGER NOT NULL CHECK(attempts BETWEEN 0 AND 4294967295),
    request_id BLOB,
    attempted_at INTEGER NOT NULL,
    FOREIGN KEY(snapshot_id,work_id) REFERENCES revision_snapshots(id,entity_id),
    FOREIGN KEY(request_id,work_id) REFERENCES acquisition_attempts(id,entity_id)
) STRICT;

CREATE INDEX external_identity_entity ON external_identities(entity_id);

CREATE INDEX collection_member_work ON collection_members(work_id);

CREATE INDEX file_chunk_ref ON file_chunks(chunk_id);

CREATE INDEX snapshot_revision ON revision_snapshots(revision_id,created_at,id);

CREATE UNIQUE INDEX media_rendition_content ON media_renditions(
    media_id,file_id,mime_type,quality,coalesce(width,0),coalesce(height,0)
);

CREATE INDEX snapshot_media_rendition ON snapshot_media(rendition_id);

CREATE INDEX watch_group_target ON watch_group_members(target_id);

CREATE INDEX user_tag_work ON work_user_tags(tag_id);

CREATE INDEX work_link_to ON work_links(to_work_id,status);

CREATE INDEX link_evidence_link ON link_evidence(link_id);

CREATE INDEX collection_suggestion_decision ON collection_suggestions(decision,updated_at,id);

CREATE UNIQUE INDEX saved_search_name ON saved_searches(user_id,name) WHERE deleted_at IS NULL;

CREATE INDEX job_history_started ON job_history(started_at DESC,id DESC);

CREATE INDEX work_list_saved ON work_current_projection(saved_at,work_id);

CREATE INDEX work_list_published ON work_current_projection(coalesce(published_at,saved_at),work_id);

CREATE INDEX work_list_updated ON work_current_projection(coalesce(updated_at,published_at,saved_at),work_id);

CREATE INDEX work_list_title ON work_current_projection(title COLLATE NOCASE,work_id);

CREATE INDEX work_list_author ON work_current_projection(author_name COLLATE NOCASE,work_id);

CREATE INDEX work_list_length ON work_current_projection(text_length,work_id);

CREATE INDEX work_list_size ON work_current_projection(logical_size,work_id);

CREATE INDEX work_list_media ON work_current_projection(media_count,work_id);

CREATE INDEX work_list_version ON work_current_projection(version_number,work_id);

CREATE INDEX snapshot_people_person ON snapshot_people(person_id);

CREATE INDEX snapshot_people_name ON snapshot_people(display_name);

CREATE INDEX snapshot_series_series ON snapshot_series(series_id);

CREATE INDEX snapshot_tags_tag ON snapshot_tags(tag_id);

CREATE INDEX tags_name ON tags(name);

CREATE INDEX discovery_decision ON discovery_candidates(decision,updated_at,id);

CREATE INDEX work_list_favorite ON work_current_projection(saved_at) WHERE favorite=1;

CREATE INDEX work_list_watching ON work_current_projection(saved_at) WHERE watching=1;

CREATE INDEX work_list_edited ON work_current_projection(saved_at) WHERE edit_id IS NOT NULL;

CREATE INDEX work_list_no_cover ON work_current_projection(saved_at) WHERE has_cover=0;

CREATE INDEX work_list_revised ON work_current_projection(saved_at) WHERE revised=1;

CREATE INDEX work_list_files ON work_current_projection(saved_at) WHERE file_count>0;

CREATE INDEX work_list_snapshot ON work_current_projection(snapshot_id,edit_id,author_name);

CREATE INDEX work_list_flags ON work_current_projection(favorite,watching,has_cover,in_series,revised,image_count,file_count,provider,content_type);

CREATE INDEX search_history_work ON search_history_documents(work_id);

CREATE INDEX execution_job_status ON execution_jobs(status,updated_at DESC);

CREATE INDEX execution_item_queue ON execution_items(job_id,status,item_type,id);

CREATE INDEX execution_item_source ON execution_items(source,source_id,item_type,id DESC);

CREATE INDEX execution_log_page ON execution_logs(job_id,id);

CREATE UNIQUE INDEX execution_item_origin ON execution_items(job_id,source_sequence) WHERE source_sequence IS NOT NULL;

CREATE UNIQUE INDEX execution_log_origin ON execution_logs(job_id,source_sequence) WHERE source_sequence IS NOT NULL;

CREATE UNIQUE INDEX acquisition_attempt_entity ON acquisition_attempts(id,entity_id);

CREATE INDEX pending_edit_images_expiry ON pending_edit_images(expires_at);

CREATE TRIGGER watch_target_kind BEFORE INSERT ON watch_targets
WHEN (SELECT kind FROM entities WHERE id=NEW.entity_id) NOT IN ('work','person','series')
BEGIN SELECT RAISE(ABORT,'unsupported watch target kind'); END;

CREATE TRIGGER snapshot_files_published_insert BEFORE INSERT ON snapshot_files
WHEN (SELECT published FROM revision_snapshots WHERE id=NEW.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_files_published_update BEFORE UPDATE ON snapshot_files
WHEN (SELECT published FROM revision_snapshots WHERE id=OLD.snapshot_id)=1 OR (SELECT published FROM revision_snapshots WHERE id=NEW.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_files_published_delete BEFORE DELETE ON snapshot_files
WHEN (SELECT published FROM revision_snapshots WHERE id=OLD.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_media_published_insert BEFORE INSERT ON snapshot_media
WHEN (SELECT published FROM revision_snapshots WHERE id=NEW.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_media_published_update BEFORE UPDATE ON snapshot_media
WHEN (SELECT published FROM revision_snapshots WHERE id=OLD.snapshot_id)=1 OR (SELECT published FROM revision_snapshots WHERE id=NEW.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_media_published_delete BEFORE DELETE ON snapshot_media
WHEN (SELECT published FROM revision_snapshots WHERE id=OLD.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_people_published_insert BEFORE INSERT ON snapshot_people
WHEN (SELECT published FROM revision_snapshots WHERE id=NEW.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_people_published_update BEFORE UPDATE ON snapshot_people
WHEN (SELECT published FROM revision_snapshots WHERE id=OLD.snapshot_id)=1 OR (SELECT published FROM revision_snapshots WHERE id=NEW.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_people_published_delete BEFORE DELETE ON snapshot_people
WHEN (SELECT published FROM revision_snapshots WHERE id=OLD.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_series_published_insert BEFORE INSERT ON snapshot_series
WHEN (SELECT published FROM revision_snapshots WHERE id=NEW.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_series_published_update BEFORE UPDATE ON snapshot_series
WHEN (SELECT published FROM revision_snapshots WHERE id=OLD.snapshot_id)=1 OR (SELECT published FROM revision_snapshots WHERE id=NEW.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_series_published_delete BEFORE DELETE ON snapshot_series
WHEN (SELECT published FROM revision_snapshots WHERE id=OLD.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_tags_published_insert BEFORE INSERT ON snapshot_tags
WHEN (SELECT published FROM revision_snapshots WHERE id=NEW.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_tags_published_update BEFORE UPDATE ON snapshot_tags
WHEN (SELECT published FROM revision_snapshots WHERE id=OLD.snapshot_id)=1 OR (SELECT published FROM revision_snapshots WHERE id=NEW.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER snapshot_tags_published_delete BEFORE DELETE ON snapshot_tags
WHEN (SELECT published FROM revision_snapshots WHERE id=OLD.snapshot_id)=1 BEGIN SELECT RAISE(ABORT,'published snapshot references are immutable'); END;

CREATE TRIGGER file_chunks_sealed_insert BEFORE INSERT ON file_chunks
WHEN (SELECT sealed FROM content_files WHERE id=NEW.file_id)=1 BEGIN SELECT RAISE(ABORT,'sealed file references are immutable'); END;

CREATE TRIGGER file_chunks_sealed_update BEFORE UPDATE ON file_chunks
WHEN (SELECT sealed FROM content_files WHERE id=OLD.file_id)=1 OR (SELECT sealed FROM content_files WHERE id=NEW.file_id)=1 BEGIN SELECT RAISE(ABORT,'sealed file references are immutable'); END;

CREATE TRIGGER file_chunks_sealed_delete BEFORE DELETE ON file_chunks
WHEN (SELECT sealed FROM content_files WHERE id=OLD.file_id)=1 BEGIN SELECT RAISE(ABORT,'sealed file references are immutable'); END;

CREATE TRIGGER source_revisions_immutable BEFORE UPDATE ON source_revisions
BEGIN SELECT RAISE(ABORT,'published record is immutable'); END;

CREATE TRIGGER edit_revisions_immutable BEFORE UPDATE ON edit_revisions WHEN OLD.sealed=1
BEGIN SELECT RAISE(ABORT,'published record is immutable'); END;

CREATE TRIGGER chunks_immutable BEFORE UPDATE ON chunks
BEGIN SELECT RAISE(ABORT,'published record is immutable'); END;

CREATE TRIGGER sealed_file_immutable BEFORE UPDATE ON content_files WHEN OLD.sealed=1 BEGIN SELECT RAISE(ABORT,'sealed file is immutable'); END;

CREATE TRIGGER source_media_immutable BEFORE UPDATE ON source_media
BEGIN SELECT RAISE(ABORT,'source media identities are immutable'); END;

CREATE TRIGGER source_tags_immutable BEFORE UPDATE ON tags
BEGIN SELECT RAISE(ABORT,'source tag names are immutable'); END;

CREATE TRIGGER edit_media_sealed_insert BEFORE INSERT ON edit_media
WHEN (SELECT sealed FROM edit_revisions WHERE id=NEW.edit_id)=1 BEGIN SELECT RAISE(ABORT,'sealed edit references are immutable'); END;

CREATE TRIGGER edit_media_sealed_update BEFORE UPDATE ON edit_media
WHEN (SELECT sealed FROM edit_revisions WHERE id=OLD.edit_id)=1 OR (SELECT sealed FROM edit_revisions WHERE id=NEW.edit_id)=1 BEGIN SELECT RAISE(ABORT,'sealed edit references are immutable'); END;

CREATE TRIGGER edit_media_sealed_delete BEFORE DELETE ON edit_media
WHEN (SELECT sealed FROM edit_revisions WHERE id=OLD.edit_id)=1 BEGIN SELECT RAISE(ABORT,'sealed edit references are immutable'); END;

CREATE TRIGGER edit_blocks_sealed_insert BEFORE INSERT ON edit_blocks
WHEN (SELECT sealed FROM edit_revisions WHERE id=NEW.edit_id)=1 BEGIN SELECT RAISE(ABORT,'sealed edit references are immutable'); END;

CREATE TRIGGER edit_blocks_sealed_update BEFORE UPDATE ON edit_blocks
WHEN (SELECT sealed FROM edit_revisions WHERE id=OLD.edit_id)=1 OR (SELECT sealed FROM edit_revisions WHERE id=NEW.edit_id)=1 BEGIN SELECT RAISE(ABORT,'sealed edit references are immutable'); END;

CREATE TRIGGER edit_blocks_sealed_delete BEFORE DELETE ON edit_blocks
WHEN (SELECT sealed FROM edit_revisions WHERE id=OLD.edit_id)=1 BEGIN SELECT RAISE(ABORT,'sealed edit references are immutable'); END;

CREATE TRIGGER acquisition_epoch_monotonic BEFORE UPDATE ON acquisition_heads
WHEN NEW.entity_id<>OLD.entity_id OR NEW.epoch<=OLD.epoch
BEGIN SELECT RAISE(ABORT,'acquisition epochs must increase'); END;

CREATE TRIGGER acquisition_scope_insert BEFORE INSERT ON acquisition_attempts
WHEN NEW.state<>'pending'
 OR NEW.epoch IS NOT (SELECT epoch FROM acquisition_heads WHERE entity_id=NEW.entity_id)
 OR NEW.base_snapshot_id IS NOT (SELECT snapshot_id FROM entity_current WHERE entity_id=NEW.entity_id)
 OR NEW.base_generation<>coalesce((SELECT generation FROM entity_current WHERE entity_id=NEW.entity_id),0)
 OR NOT EXISTS(SELECT 1 FROM external_identities e WHERE e.entity_id=NEW.entity_id AND e.provider=NEW.provider AND e.kind=NEW.kind AND e.external_key=NEW.external_key)
BEGIN SELECT RAISE(ABORT,'acquisition scope does not own its entity'); END;

CREATE TRIGGER acquisition_header_immutable BEFORE UPDATE ON acquisition_attempts
WHEN OLD.state<>'pending' OR NEW.id<>OLD.id OR NEW.entity_id<>OLD.entity_id OR NEW.provider<>OLD.provider OR NEW.kind<>OLD.kind OR NEW.external_key<>OLD.external_key OR NEW.route<>OLD.route OR NEW.epoch<>OLD.epoch OR NEW.base_snapshot_id IS NOT OLD.base_snapshot_id OR NEW.base_generation<>OLD.base_generation OR NEW.started_at<>OLD.started_at
BEGIN SELECT RAISE(ABORT,'acquisition context is immutable'); END;

CREATE TRIGGER acquisition_completion_link BEFORE UPDATE ON acquisition_attempts
WHEN NEW.state='complete' AND NOT EXISTS(
    SELECT 1 FROM acquisition_observations o WHERE o.id=NEW.observation_id
    AND o.entity_id=NEW.entity_id AND o.request_id=NEW.id
    AND o.request_hash=NEW.input_manifest_file_id AND o.result_snapshot_id=NEW.result_snapshot_id
    AND o.route=NEW.route
)
BEGIN SELECT RAISE(ABORT,'acquisition completion does not match its observation'); END;

CREATE TRIGGER acquisition_input_pending BEFORE INSERT ON acquisition_inputs
WHEN (SELECT state FROM acquisition_attempts WHERE id=NEW.attempt_id)<>'pending'
BEGIN SELECT RAISE(ABORT,'closed acquisition inputs are immutable'); END;

CREATE TRIGGER acquisition_input_immutable BEFORE UPDATE ON acquisition_inputs
BEGIN SELECT RAISE(ABORT,'acquisition inputs are immutable'); END;

CREATE TRIGGER acquisition_input_delete BEFORE DELETE ON acquisition_inputs
WHEN (SELECT state FROM acquisition_attempts WHERE id=OLD.attempt_id)<>'pending'
BEGIN SELECT RAISE(ABORT,'closed acquisition inputs are immutable'); END;

CREATE TRIGGER external_identity_immutable BEFORE UPDATE ON external_identities
BEGIN SELECT RAISE(ABORT,'external identities are immutable'); END;

CREATE TRIGGER source_entity_state_kind BEFORE INSERT ON source_entity_state
WHEN (SELECT kind FROM entities WHERE id=NEW.entity_id) NOT IN ('work','person','series')
BEGIN SELECT RAISE(ABORT,'source state must belong to a source entity'); END;

CREATE TRIGGER source_entity_state_owner BEFORE UPDATE ON source_entity_state
WHEN NEW.entity_id<>OLD.entity_id
BEGIN SELECT RAISE(ABORT,'source state owner is immutable'); END;

CREATE TRIGGER saved_search_identity BEFORE UPDATE ON saved_searches
WHEN NEW.id<>OLD.id OR NEW.user_id<>OLD.user_id OR NEW.created_at<>OLD.created_at OR NEW.position<>OLD.position
BEGIN SELECT RAISE(ABORT,'saved search identity is immutable'); END;

CREATE TRIGGER saved_search_generation BEFORE UPDATE ON saved_searches
WHEN NEW.generation<>OLD.generation+1
BEGIN SELECT RAISE(ABORT,'saved search generation must advance'); END;

CREATE TRIGGER saved_search_delete BEFORE DELETE ON saved_searches
BEGIN SELECT RAISE(ABORT,'saved searches require tombstones'); END;

CREATE TRIGGER reader_binding_source BEFORE INSERT ON reader_binding_sets
WHEN NEW.sealed<>0 OR NOT EXISTS(SELECT 1 FROM revision_snapshots s JOIN works w ON w.id=s.entity_id
    WHERE s.id=NEW.snapshot_id AND s.entity_id=NEW.entity_id AND s.published=1
      AND s.manifest_hash=NEW.source_manifest AND s.body_file_id=NEW.body_file_id)
BEGIN SELECT RAISE(ABORT,'reader bindings must match the published work and body'); END;

CREATE TRIGGER reader_binding_header_delete BEFORE DELETE ON reader_binding_sets
WHEN OLD.sealed=1 BEGIN SELECT RAISE(ABORT,'reader binding set is immutable'); END;

CREATE TRIGGER reader_binding_insert BEFORE INSERT ON reader_bindings
WHEN (SELECT sealed FROM reader_binding_sets WHERE snapshot_id=NEW.snapshot_id AND recipe=NEW.recipe)=1
BEGIN SELECT RAISE(ABORT,'reader bindings are immutable'); END;

CREATE TRIGGER reader_binding_update BEFORE UPDATE ON reader_bindings
BEGIN SELECT RAISE(ABORT,'reader bindings are immutable'); END;

CREATE TRIGGER reader_binding_delete BEFORE DELETE ON reader_bindings
WHEN (SELECT sealed FROM reader_binding_sets WHERE snapshot_id=OLD.snapshot_id AND recipe=OLD.recipe)=1
BEGIN SELECT RAISE(ABORT,'reader bindings are immutable'); END;

CREATE TRIGGER acquisition_reader_scope BEFORE INSERT ON acquisition_reader_outputs
WHEN NOT EXISTS(SELECT 1 FROM acquisition_attempts a JOIN reader_binding_sets r
    ON r.entity_id=a.entity_id AND r.snapshot_id=NEW.snapshot_id AND r.recipe=NEW.recipe
    WHERE a.id=NEW.attempt_id AND a.state='pending' AND a.kind='work'
      AND a.entity_id=NEW.entity_id AND r.sealed=1 AND r.bindings_hash=NEW.bindings_hash)
BEGIN SELECT RAISE(ABORT,'reader output must match the pending acquisition and sealed bindings'); END;

CREATE TRIGGER acquisition_reader_completion BEFORE UPDATE ON acquisition_attempts
WHEN EXISTS(SELECT 1 FROM acquisition_reader_outputs r WHERE r.attempt_id=OLD.id
    AND (NEW.state<>'complete' OR NEW.entity_id<>r.entity_id OR NEW.result_snapshot_id IS NOT r.snapshot_id))
BEGIN SELECT RAISE(ABORT,'acquisition completion must preserve its reader output'); END;

CREATE TRIGGER acquisition_reader_delete BEFORE DELETE ON acquisition_reader_outputs
BEGIN SELECT RAISE(ABORT,'acquisition reader outputs are immutable'); END;

CREATE TRIGGER job_history_item_scope BEFORE INSERT ON job_history_items
WHEN (NEW.entity_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM entities e WHERE e.id=NEW.entity_id AND e.kind=CASE
    WHEN NEW.item_type IN ('work','candidate') THEN 'work'
    WHEN NEW.target_type IN ('author','creator') THEN 'person'
    ELSE NEW.target_type END))
 OR (NEW.item_type IN ('work','candidate') AND NEW.result_work_id IS NOT NULL AND NEW.result_work_id IS NOT NEW.entity_id)
BEGIN SELECT RAISE(ABORT,'job history item scope is inconsistent'); END;

CREATE TRIGGER job_history_item_scope_update BEFORE UPDATE ON job_history_items
WHEN (NEW.entity_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM entities e WHERE e.id=NEW.entity_id AND e.kind=CASE
    WHEN NEW.item_type IN ('work','candidate') THEN 'work'
    WHEN NEW.target_type IN ('author','creator') THEN 'person'
    ELSE NEW.target_type END))
 OR (NEW.item_type IN ('work','candidate') AND NEW.result_work_id IS NOT NULL AND NEW.result_work_id IS NOT NEW.entity_id)
BEGIN SELECT RAISE(ABORT,'job history item scope is inconsistent'); END;

CREATE TRIGGER job_history_insert BEFORE INSERT ON job_history WHEN NEW.sealed<>0
BEGIN SELECT RAISE(ABORT,'job history must be assembled before sealing'); END;

CREATE TRIGGER job_history_update BEFORE UPDATE ON job_history WHEN OLD.sealed=1
BEGIN SELECT RAISE(ABORT,'sealed job history is immutable'); END;

CREATE TRIGGER job_history_delete BEFORE DELETE ON job_history WHEN OLD.sealed=1
BEGIN SELECT RAISE(ABORT,'sealed job history is immutable'); END;

CREATE TRIGGER job_history_item_insert BEFORE INSERT ON job_history_items
WHEN (SELECT sealed FROM job_history WHERE id=NEW.job_id)=1
BEGIN SELECT RAISE(ABORT,'sealed job history items are immutable'); END;

CREATE TRIGGER job_history_item_update BEFORE UPDATE ON job_history_items
WHEN (SELECT sealed FROM job_history WHERE id=OLD.job_id)=1 OR (SELECT sealed FROM job_history WHERE id=NEW.job_id)=1
BEGIN SELECT RAISE(ABORT,'sealed job history items are immutable'); END;

CREATE TRIGGER job_history_item_delete BEFORE DELETE ON job_history_items
WHEN (SELECT sealed FROM job_history WHERE id=OLD.job_id)=1
BEGIN SELECT RAISE(ABORT,'sealed job history items are immutable'); END;

CREATE TRIGGER job_history_log_insert BEFORE INSERT ON job_history_logs
WHEN (SELECT sealed FROM job_history WHERE id=NEW.job_id)=1
BEGIN SELECT RAISE(ABORT,'sealed job history logs are immutable'); END;

CREATE TRIGGER job_history_log_update BEFORE UPDATE ON job_history_logs
WHEN (SELECT sealed FROM job_history WHERE id=OLD.job_id)=1 OR (SELECT sealed FROM job_history WHERE id=NEW.job_id)=1
BEGIN SELECT RAISE(ABORT,'sealed job history logs are immutable'); END;

CREATE TRIGGER job_history_log_delete BEFORE DELETE ON job_history_logs
WHEN (SELECT sealed FROM job_history WHERE id=OLD.job_id)=1
BEGIN SELECT RAISE(ABORT,'sealed job history logs are immutable'); END;

CREATE TRIGGER execution_item_identity BEFORE INSERT ON execution_items
WHEN NEW.entity_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM external_identities x WHERE x.entity_id=NEW.entity_id
      AND x.provider=NEW.source AND x.external_key=NEW.source_id
      AND x.kind=CASE WHEN NEW.item_type IN ('work','candidate') OR NEW.target_type='work' THEN 'work'
                      WHEN NEW.target_type IN ('author','creator') THEN 'person' ELSE 'series' END
) BEGIN SELECT RAISE(ABORT,'execution item identity mismatch'); END;

CREATE TRIGGER execution_item_result BEFORE UPDATE OF result_work_id ON execution_items
WHEN NEW.result_work_id IS NOT NULL AND NEW.result_work_id IS NOT NEW.entity_id
BEGIN SELECT RAISE(ABORT,'execution result belongs to another work'); END;

CREATE TRIGGER execution_item_identity_update BEFORE UPDATE OF source,source_id,entity_id,item_type,target_type ON execution_items
WHEN NEW.entity_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM external_identities x WHERE x.entity_id=NEW.entity_id
      AND x.provider=NEW.source AND x.external_key=NEW.source_id
      AND x.kind=CASE WHEN NEW.item_type IN ('work','candidate') OR NEW.target_type='work' THEN 'work'
                      WHEN NEW.target_type IN ('author','creator') THEN 'person' ELSE 'series' END
) BEGIN SELECT RAISE(ABORT,'execution item identity mismatch'); END;

CREATE TRIGGER acquisition_observations_immutable BEFORE UPDATE ON acquisition_observations
BEGIN SELECT RAISE(ABORT,'published record is immutable'); END;

CREATE TRIGGER media_observations_immutable BEFORE UPDATE ON media_observations
BEGIN SELECT RAISE(ABORT,'media observations are immutable'); END;

CREATE TRIGGER media_renditions_immutable BEFORE UPDATE ON media_renditions
BEGIN SELECT RAISE(ABORT,'media renditions are immutable'); END;

CREATE TRIGGER published_snapshot_immutable BEFORE UPDATE ON revision_snapshots
WHEN OLD.published = 1 BEGIN SELECT RAISE(ABORT,'published snapshot is immutable'); END;

CREATE TRIGGER reader_binding_header_update BEFORE UPDATE ON reader_binding_sets
WHEN OLD.sealed=1 OR NEW.entity_id<>OLD.entity_id OR NEW.snapshot_id<>OLD.snapshot_id OR NEW.recipe<>OLD.recipe
 OR NEW.source_manifest<>OLD.source_manifest OR NEW.body_file_id<>OLD.body_file_id OR NEW.bindings_hash<>OLD.bindings_hash
BEGIN SELECT RAISE(ABORT,'reader binding set is immutable'); END;

CREATE TRIGGER acquisition_reader_update BEFORE UPDATE ON acquisition_reader_outputs
BEGIN SELECT RAISE(ABORT,'acquisition reader outputs are immutable'); END;

INSERT INTO library_tasks(name,created_at)
VALUES('fold_volatile_revisions', CAST(unixepoch('subsec')*1000 AS INTEGER));
INSERT INTO sqlite_sequence(name,seq) VALUES('outbox',0);

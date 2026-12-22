export const LOCAL_RETRIEVAL_IDS=["list_dir","read_file","search_text","search_code","ast_grep_search","lsp","obsidian_search","obsidian_list_files","obsidian_read_file","obsidian_read_section","imported_docs"] as const;
export const isLocalRetrievalId=(id:string)=>LOCAL_RETRIEVAL_IDS.some(v=>v===id);

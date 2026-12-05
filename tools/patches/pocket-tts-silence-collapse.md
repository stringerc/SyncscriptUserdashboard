# pocket-tts 4.0.1 — silence-run collapse patch
#
# Applied to: ~/.cortex/venvs/mlx/lib/python3.11/site-packages/pocket_tts/models/tts_model.py
# Survives until `pip install -U pocket-tts` in that venv.
#
# Problem: generate_audio_stream() generates each sentence chunk
# independently; the model pads both edges with learned silence.
# Concatenated, long replies carry ~20-30% dead air (measured: 6.8s of
# silence in a 27.6s WAV, gaps up to 0.9s) — audible as choppy,
# stretched speech on every surface (visualizer, iMessage, Discord).
#
# Fix: the per-chunk yield loop was wrapped in _stream_all_frames() and
# the public stream now passes through _collapse_silence_runs(), which
# caps any run of sub-threshold frames (mean |x| <= 0.01) at 0.32s.
# Natural phrasing pauses pass through; dead air is withheld, never
# delayed — streaming/TTFB unchanged.
#
# Re-apply after upgrade: replace the `for chunk in chunks:` loop in
# generate_audio_stream with the _stream_all_frames/_collapse_silence_runs
# pair (see git history of this venv file or the diff below).
#
# --- patched region (generate_audio_stream tail) ---
        def _stream_all_frames() -> Iterator[torch.Tensor]:
            for chunk in chunks:
                if stop.is_set():
                    break
                text_to_generate, frames_after_eos_guess = prepare_text_prompt(
                    chunk,
                    self.pad_with_spaces_for_short_inputs,
                    self.remove_semicolons,
                    self.append_terminal_punctuation,
                    self.capitalize_first_letter,
                    self.replace_characters,
                )
                frames_after_eos_guess += 2
                effective_frames = (
                    frames_after_eos if frames_after_eos is not None else frames_after_eos_guess
                )
                yield from self._generate_audio_stream_short_text(
                    model_state=model_state,
                    text_to_generate=text_to_generate,
                    frames_after_eos=effective_frames,
                    copy_state=copy_state,
                    stop=stop,
                )

        yield from self._collapse_silence_runs(_stream_all_frames())

    def _collapse_silence_runs(
        self, frames: Iterator[torch.Tensor]
    ) -> Iterator[torch.Tensor]:
        """Cap intra-utterance silence runs at ~0.32s.

        Each sentence chunk is generated independently and the model pads
        both edges with learned silence; concatenated, long replies carry
        ~20-30% dead air that reads as choppy, stretched speech. Runs
        shorter than the cap are natural phrasing and pass through
        untouched; longer runs are truncated so speech stays continuous.
        Streaming is preserved — frames are only withheld, never delayed.
        """
        max_silence_sec = 0.32
        silence_sec = 0.0
        voiced_floor = 0.01
        sample_rate = float(self.config.mimi.sample_rate)
        for fr in frames:
            try:
                voiced = float(fr.detach().float().abs().mean().item()) > voiced_floor
            except Exception:
                voiced = True
            if voiced:
                silence_sec = 0.0
                yield fr
            else:
                dur = fr.shape[-1] / sample_rate if getattr(fr, "ndim", 0) else 0.0
                if silence_sec + dur <= max_silence_sec:
                    silence_sec += dur
                    yield fr


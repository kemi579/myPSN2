ENTRY(audio_cave_entry)
SECTIONS
{
  . = 0x0;
  .text : {
    *(.text.entry)
    *(.text*)
    *(.rodata*)
  }
  /DISCARD/ : {
    *(.comment)
    *(.note*)
    *(.eh_frame*)
  }
}

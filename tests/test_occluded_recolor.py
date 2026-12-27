"""Single-pin recolours: object identity and edit evidence must agree across occlusions."""
from io import BytesIO
import base64

from PIL import Image, ImageChops, ImageDraw
import pytest

from backend.services.image_edit import composite_notes, open_edit_image, prepare_notes
from backend.services.image_edit_instances import contrast_key, instance_recolor
from backend.schemas import GenerationJobCreate
from backend.services.generation_jobs import GenerationJobRepository
from backend.services.openai_codex_native import OpenAICodexNativeProvider


def png(image):
    out = BytesIO()
    image.save(out,"PNG")
    return out.getvalue()


def witness(original,mask,ctx):
    key=contrast_key(instance_recolor(ctx))[1]
    image=original.copy()
    dye=Image.new("HSV",(1,1),(key,238,180)).convert("RGB").getpixel((0,0))
    image.paste(dye+(255,),mask=mask)
    return image


def verified(proposal,ctx,mask):
    return composite_notes(png(proposal),ctx,png(witness(ctx[0],mask,ctx)))


def fixture(note="紅布換成橙布"):
    original = Image.new("RGBA",(180,135),(106,122,140,255))
    garment = Image.new("L",original.size)
    for box in [(36,44,75,76),(95,49,127,80),(50,95,104,126)]:
        ImageDraw.Draw(garment).rectangle(box,fill=255)
    for value in range(135):
        for x in range(180):
            if garment.getpixel((x,value)):
                original.putpixel((x,value),(120+value%65,22,32,255))
    original.paste((150,22,30,255),(82,9,115,30))  # a separate, same-colour accessory
    changed = original.copy()
    changed.paste((198,100,22,255),mask=garment)
    context=prepare_notes(png(original),{"mode":"notes","notes":[{"kind":"pin","points":[[.32,.46]],"text":note}]})[3]
    return original,garment,changed,context


@pytest.mark.parametrize("note",["紅布換成橙布","藍袋換成綠袋"])
def test_recolours_all_confirmed_pieces_and_only_the_pieces(note):
    original,mask,proposed,context=fixture()
    if note.startswith("藍"):
        original.paste((30,45,186,255),mask=mask)
        proposed=original.copy()
        proposed.paste((36,170,42,255),mask=mask)
        context=prepare_notes(png(original),{"mode":"notes","notes":[{"kind":"pin","points":[[.32,.46]],"text":note}]})[3]
    result=open_edit_image(verified(proposed,context,mask))
    for xy in [(62,55),(110,64),(78,106)]:
        assert result.getpixel(xy)!=original.getpixel(xy)
    assert not Image.composite(ImageChops.difference(original,result).convert("RGB"),Image.new("RGB",original.size),mask.point(lambda v:255-v)).getbbox()


@pytest.mark.parametrize("disagreement",["no change","lighting only","one speck","piece omitted","wrong hat","bridged hat"])
def test_rejects_ambiguous_piece_without_partially_applying(disagreement):
    original,mask,proposed,context=fixture()
    before=context[0].tobytes()
    tail=(50,95,105,127)
    if disagreement in ("no change","lighting only","one speck"):
        proposed.paste(original.crop(tail),tail)
        if disagreement=="lighting only":
            proposed.paste(original.crop(tail).point(lambda v:min(255,v+5)),tail)
        if disagreement=="one speck":
            proposed.putpixel((60,110),(202,105,15,255))
    elif disagreement=="piece omitted":
        mask.paste(0,tail)
    else:
        mask.paste(255,(82,9,115,30))
        if disagreement=="bridged hat":
            ImageDraw.Draw(mask).line((93,29,108,50),fill=255)
    with pytest.raises(ValueError,match="Semantic"):
        verified(proposed,context,mask)
    assert context[0].tobytes()==before


def test_thin_false_bridge_cannot_paint_a_smaller_unedited_accessory():
    original,mask,proposed,context=fixture()
    mask.paste(255,(90,17,100,27))
    ImageDraw.Draw(mask).line((96,26,108,50),fill=255,width=3)
    with pytest.raises(ValueError,match="Semantic"):
        verified(proposed,context,mask)


def test_achromatic_shadow_is_not_a_failed_material_change_or_permission_to_paint():
    original,mask,proposed,_=fixture()
    shadow=(15,83,30,98)
    original.paste((15,13,12,255),shadow)
    proposed.paste((38,17,8,255),shadow)
    mask.paste(255,shadow)
    ctx=prepare_notes(png(original),{"mode":"notes","notes":[{"kind":"pin","points":[[.32,.46]],"text":"Turn the red cloth to orange"}]})[3]
    result=open_edit_image(verified(proposed,ctx,mask))
    assert result.crop(shadow).tobytes()==original.crop(shadow).tobytes()
    assert result.getpixel((110,64))!=original.getpixel((110,64))


def test_orange_material_follows_proposed_tone_without_flattening_source_texture():
    original,mask,proposed,ctx=fixture()
    proposed.paste((219,101,17,255),mask=mask)
    result=open_edit_image(verified(proposed,ctx,mask))
    r,g,b,_=result.getpixel((62,55))
    assert r>original.getpixel((62,55))[0]+10 and 1.7<r/g<2.7 and b<g
    assert result.getpixel((62,49))[0]<r


def test_undersegmented_edge_recovers_only_connected_observed_material():
    original,mask,proposed,ctx=fixture()
    # Actual edit extends beyond an imperfect segmentation, against a similar-colour accessory.
    imprint=witness(original,mask,ctx)
    edge=(36,44,39,77)
    # Partly occluded material: a known contribution from the keyed dye, but
    # the measured pixel itself is nowhere near pure cyan.
    imprint.paste(Image.blend(original.crop(edge),imprint.crop(edge),.32),edge)
    result=open_edit_image(composite_notes(png(proposed),ctx,png(imprint)))
    assert result.getpixel((36,63))!=original.getpixel((36,63))
    assert result.getpixel((35,63))==original.getpixel((35,63))
    assert result.getpixel((95,19))==original.getpixel((95,19))


def test_minor_shadow_fragment_requires_local_evidence_and_no_visible_unedited_core():
    original,mask,proposed,_=fixture()
    box=(73,80,88,92)
    original.paste((23,19,18,255),box)
    proposed.paste((22,20,15,255),box)
    mask.paste(255,box)
    for x in range(75,87,3):
        original.putpixel((x,84),(90,19,18,255))
        proposed.putpixel((x,84),(152,80,22,255))
    ctx=prepare_notes(png(original),{"mode":"notes","notes":[{"kind":"pin","points":[[.32,.46]],"text":"Turn the red cloth to orange"}]})[3]
    result=open_edit_image(verified(proposed,ctx,mask))
    assert result.getpixel((79,85))==original.getpixel((79,85))


@pytest.mark.parametrize("in_witness",[True,False])
@pytest.mark.parametrize("strip,pigment",[
    ((145,40,147,111),(150,22,30,255)),   # narrow strap
    ((142,40,162,90),(120,85,85,255)),    # muted material
    ((142,40,162,90),(36,10,11,255)),     # dark but chromatic material
    ((142,40,162,90),(120,100,100,255)),   # softly weighted desaturated pigment
    ((76,44,80,77),(120,100,100,255)),     # directly adjacent but not part of cloth
    ((142,40,162,90),(140,15,40,255)),     # wine red at the hue wraparound
])
def test_refuses_one_sided_colour_on_detached_material(in_witness,strip,pigment):
    original,mask,proposed,_=fixture()
    original.paste(pigment,strip)
    proposed.paste(pigment if in_witness else (155,91,20,255),strip)
    if in_witness:
        mask.paste(255,strip)
    ctx=prepare_notes(png(original),{"notes":[{"kind":"pin","points":[[.32,.46]],"text":"Turn the red cloth to orange"}]})[3]
    with pytest.raises(ValueError,match="Semantic"):
        verified(proposed,ctx,mask)


def test_borrowed_neighbour_cannot_colour_an_exactly_unchanged_edge():
    original,mask,proposed,_=fixture()
    original.paste((150,22,30,255),(76,44,77,77))
    proposed.paste((150,22,30,255),(76,44,77,77))
    mask.paste(255,(76,44,77,77))
    ctx=prepare_notes(png(original),{"notes":[{"kind":"pin","points":[[.32,.46]],"text":"Turn the red cloth to orange"}]})[3]
    result=open_edit_image(verified(proposed,ctx,mask))
    assert result.crop((76,44,77,77)).tobytes()==original.crop((76,44,77,77)).tobytes()


def test_proposal_texture_jitter_outside_object_is_not_a_second_deliberate_recolour():
    original,mask,proposed,_=fixture()
    patch=(133,48,161,91)
    for y in range(patch[1],patch[3]):
        for x in range(patch[0],patch[2]):
            colours=((159,22,25,255),(170,95,24,255))
            original.putpixel((x,y),colours[(x+y)%2])
            proposed.putpixel((x,y),colours[(x+y+1)%2])
    ctx=prepare_notes(png(original),{"notes":[{"kind":"pin","points":[[.32,.46]],"text":"Turn the red cloth to orange"}]})[3]
    result=open_edit_image(verified(proposed,ctx,mask))
    assert result.crop(patch).tobytes()==original.crop(patch).tobytes()


@pytest.mark.parametrize("surround",[(20,40,190,255),(20,180,40,255),(200,190,20,255)])
def test_registration_tolerance_does_not_hide_a_narrow_strip_on_coloured_ground(surround):
    original,mask,proposed,_=fixture()
    for im in (original,proposed):
        im.paste(surround,(133,35,174,119))
    original.paste((150,22,30,255),(145,40,147,111))
    proposed.paste((155,91,20,255),(145,40,147,111))
    ctx=prepare_notes(png(original),{"notes":[{"kind":"pin","points":[[.32,.46]],"text":"Turn the red cloth to orange"}]})[3]
    with pytest.raises(ValueError,match="Semantic"):
        verified(proposed,ctx,mask)


def test_warm_drift_on_adjacent_print_does_not_authorize_paint():
    original,mask,proposed,_=fixture()
    inset=(76,46,83,74)
    original.paste((128,38,46,255),inset)
    proposed.paste((138,65,52,255),inset)  # looks warmer, not an object authorization
    ctx=prepare_notes(png(original),{"notes":[{"kind":"pin","points":[[.32,.46]],"text":"Turn the red cloth to orange"}]})[3]
    key=witness(original,mask,ctx)
    key.paste((152,105,78,255),inset)  # no cyan identity, only a shift toward ochre
    try:
        out=open_edit_image(composite_notes(png(proposed),ctx,png(key)))
    except ValueError as exc:
        assert "Semantic" in str(exc)
    else:
        assert out.crop(inset).tobytes()==original.crop(inset).tobytes()


def test_native_recolour_locates_the_object_without_showing_the_proposal(tmp_path,monkeypatch):
    original,matte,proposal,_=fixture()
    edit={"mode":"notes","notes":[{"kind":"pin","points":[[.32,.46]],"text":"Change the red scarf to orange"}]}
    source=png(original)
    clean,guide,_,ctx=prepare_notes(source,edit)
    repo=GenerationJobRepository(tmp_path)
    seed=repo.create_job(GenerationJobCreate(provider="manual_upload",prompt_text="source"))
    seed=repo.stage_result(seed.id,source,"source.png",{})
    calls=[]
    def collect(_,prompt,**args):
        calls.append(prompt)
        inputs=[base64.b64decode(i["image_url"].split(",")[1]) for i in args["input_images"]]
        # Both passes must see the same normalized origin and guide. The
        # second identifies the garment without seeing the proposal.
        assert inputs == [clean, guide]
        assert open_edit_image(inputs[0]).tobytes() == original.tobytes()
        assert all(open_edit_image(frame).tobytes() != proposal.tobytes() for frame in inputs)
        if len(calls)==2:
            assert "cyan" in prompt and "orange" not in prompt
        return base64.b64encode(png(proposal if len(calls)==1 else witness(original,matte,ctx))).decode(),{}
    monkeypatch.setattr(OpenAICodexNativeProvider,"_collect_image",collect)
    job=repo.create_job(GenerationJobCreate(provider="openai_codex_oauth_native",prompt_text="local edit",parameters={
        "image_edit":edit,"input_images":[{"source":"generated","result_path":seed.result_path}]}))
    done=OpenAICodexNativeProvider().run_job(tmp_path,job.id)
    assert done.status=="succeeded" and len(calls)==2
    assert open_edit_image((tmp_path/done.result_path).read_bytes()).getpixel((78,106))!=original.getpixel((78,106))
